import datetime
import importlib.util
import pathlib
import re
import sys
import unittest
from zoneinfo import ZoneInfo

sys.dont_write_bytecode = True

APPS = pathlib.Path(__file__).resolve().parents[3] / "apps"


def load(path):
    spec = importlib.util.spec_from_file_location(f"mcp_{path.parent.name.replace('-', '_')}", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


radicale = load(APPS / "radicale" / "mcp-server.py")
AMSTERDAM = ZoneInfo("Europe/Amsterdam")

EVENT = "\r\n".join([
    "BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:1", "DTSTART:20261201T140000", "DTEND:20261201T150000",
    "SUMMARY:Dentist", "SEQUENCE:1", "BEGIN:VALARM", "ACTION:DISPLAY", "SUMMARY:Reminder", "DURATION:PT15M",
    "TRIGGER:-PT15M", "END:VALARM", "END:VEVENT", "END:VCALENDAR", "",
])


class TextTests(unittest.TestCase):
    def test_escape_fold_unfold_round_trip(self):
        title = "Lunch; with Søren, Ana and a very long name " * 3 + "\nsecond line"
        line = radicale.fold(f"SUMMARY:{radicale.escape(title)}")
        self.assertTrue(all(len(piece.encode()) <= 75 for piece in line.split("\r\n")))
        (unfolded,) = radicale.unfold(line + "\r\n")
        self.assertEqual(radicale.unescape(radicale.split_property(unfolded)[2]), title.strip())

    def test_escape_drops_a_bare_carriage_return(self):
        self.assertEqual(radicale.escape("one\rtwo\r\nthree\x07"), "onetwo\\nthree")

    def test_unfold_keeps_a_unicode_line_separator_inside_its_line(self):
        self.assertEqual(radicale.unfold("SUMMARY:a b\r\nUID:1\r\n"), ["SUMMARY:a b", "UID:1"])

    def test_split_property_drops_a_group_prefix(self):
        self.assertEqual(radicale.split_property("item1.EMAIL;type=INTERNET:ana@example.com"), ("EMAIL", {"TYPE": "INTERNET"}, "ana@example.com"))


class RewriteTests(unittest.TestCase):
    def test_a_rename_leaves_the_alarm_and_the_times_alone(self):
        written = radicale.rewrite_event(EVENT, None, "Dentist (moved)", 2).decode()
        self.assertIn("DTSTART:20261201T140000\r\n", written)
        self.assertIn("DTEND:20261201T150000\r\n", written)
        self.assertIn("SUMMARY:Reminder\r\nDURATION:PT15M\r\n", written)
        self.assertIn("SUMMARY:Dentist (moved)\r\n", written)
        self.assertNotIn("SUMMARY:Dentist\r\n", written)
        self.assertEqual(written.count("SEQUENCE:"), 1)

    def test_a_move_rewrites_the_times_and_keeps_the_title(self):
        start = datetime.datetime(2026, 12, 2, 9, tzinfo=AMSTERDAM)
        written = radicale.rewrite_event(EVENT, (start, start + datetime.timedelta(hours=1)), "", 2).decode()
        self.assertIn("DTSTART:20261202T080000Z\r\n", written)
        self.assertNotIn("DTSTART:20261201T140000", written)
        self.assertIn("SUMMARY:Dentist\r\n", written)
        self.assertIn("DURATION:PT15M\r\n", written)


class MomentTests(unittest.TestCase):
    def test_a_time_the_clocks_skip_is_refused(self):
        with self.assertRaisesRegex(radicale.ToolError, "skip"):
            radicale.read_moment("2026-03-29 02:30", "start", AMSTERDAM, "Europe/Amsterdam")

    def test_an_offset_is_kept_as_given(self):
        moment = radicale.read_moment("2026-12-01T14:00+02:00", "start", AMSTERDAM, "Europe/Amsterdam")
        self.assertEqual(moment.utcoffset(), datetime.timedelta(hours=2))

    def test_a_timed_moment_without_a_known_zone_is_refused(self):
        with self.assertRaisesRegex(radicale.ToolError, "time_zone"):
            radicale.read_moment("2026-12-01 14:00", "start", radicale.UTC, radicale.UNKNOWN_ZONE)

    def test_without_a_known_zone_an_offset_and_an_all_day_event_still_pass(self):
        self.assertEqual(radicale.read_moment("2026-12-01T14:00Z", "start", radicale.UTC, radicale.UNKNOWN_ZONE).hour, 14)
        self.assertEqual(radicale.read_moment("2026-12-01", "start", radicale.UTC, radicale.UNKNOWN_ZONE), datetime.date(2026, 12, 1))

    def test_add_event_refuses_a_time_when_no_zone_is_known(self):
        calendars = [{"components": {"VEVENT"}, "id": "default-calendar", "kind": "calendar", "name": "Calendar", "zone": ""}]
        original = (radicale.radicale.collections, radicale.radicale.owner_zone, radicale.radicale.send)
        sent = []
        radicale.radicale.collections = lambda: calendars
        radicale.radicale.owner_zone = lambda _calendars: None
        radicale.radicale.send = lambda *call: sent.append(call) or ("", None)
        try:
            with self.assertRaisesRegex(radicale.ToolError, "time_zone"):
                radicale.add_event({"start": "2026-12-01 14:00", "title": "Dentist"})
            self.assertEqual(sent, [])
            radicale.add_event({"start": "2026-12-01", "title": "Holiday"})
            self.assertEqual(len(sent), 1)
        finally:
            radicale.radicale.collections, radicale.radicale.owner_zone, radicale.radicale.send = original


class EventIdTests(unittest.TestCase):
    def test_an_id_from_list_events_is_read(self):
        self.assertEqual(radicale.parse_event_id("default-calendar/1234.ics"), ("default-calendar", "1234.ics"))

    def test_paths_and_urls_are_refused(self):
        for value in ("../x.ics", "default-calendar/..", "default-calendar/a/b.ics", "default-calendar/a\\b.ics", "http://evil/x.ics", "/x.ics", "default-calendar/"):
            with self.subTest(value=value), self.assertRaises(radicale.ToolError):
                radicale.parse_event_id(value)


class ContactTests(unittest.TestCase):
    def test_an_apple_card_keeps_its_email_and_address(self):
        card = "\r\n".join([
            "BEGIN:VCARD", "VERSION:3.0", "FN:Ana Lopes", "item1.EMAIL;type=INTERNET;type=pref:ana@example.com",
            "item2.ADR;type=HOME:;;Main Street 1;Utrecht;;3511;Netherlands", "item2.X-ABLabel:home", "END:VCARD", "",
        ])
        contact = radicale.contact_of(card)
        self.assertEqual(contact["emails"], ["ana@example.com"])
        self.assertEqual(contact["addresses"], ["Main Street 1, Utrecht, 3511, Netherlands"])
        self.assertTrue(radicale.contact_matches(contact, ["utrecht"]))


class NoDeleteTests(unittest.TestCase):
    pass


def no_delete(path):
    def check(self):
        self.assertIsNone(re.search(r"""["']DELETE["']""", path.read_text(encoding="utf-8")), f"{path} sends DELETE")
    return check


for server in sorted(APPS.glob("*/mcp-server.py")):
    setattr(NoDeleteTests, f"test_{server.parent.name.replace('-', '_')}_never_deletes", no_delete(server))


if __name__ == "__main__":
    unittest.main()
