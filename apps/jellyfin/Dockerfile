# Jellyfin 12.4 (tag 12.4.20261026-211555), multi-arch index.
FROM jellyfin/jellyfin@sha256:fea863d0cd9ec445985d9c75fc6ed64e38a1d2766cf0c250a33d553f4fc1b771

COPY entrypoint.sh /mos-entrypoint.sh
# Finishes the wizard as the owner, mints the key and the libraries; Suite Manager runs it once healthy.
COPY mos-account /usr/local/bin/mos-account
RUN sed -i 's/\r$//' /mos-entrypoint.sh /usr/local/bin/mos-account && chmod +x /mos-entrypoint.sh && chmod 0755 /usr/local/bin/mos-account
ENTRYPOINT ["/bin/bash", "/mos-entrypoint.sh"]
