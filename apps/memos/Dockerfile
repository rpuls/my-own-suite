# Memos 26.11.0.
FROM ghcr.io/usememos/memos@sha256:087e7dc6b76b31fcd1107a5767398b2a310ced209adb791efd8760c745dc8034

COPY registration.json /etc/memos/config/registration.json
# Make the owner the first user, who becomes the administrator, and issue or revoke the
# AI tools' token; Suite Manager runs them in the running container.
COPY mos-account mos-ai-token mos-sign-in mos-start /usr/local/bin/
COPY mos-api.sh /usr/local/lib/mos/mos-api.sh
# MOS package snapshots are 0600 root, and Memos reads its config after dropping to UID 10001.
RUN chmod 0644 /etc/memos/config/registration.json \
  && sed -i 's/\r$//' /usr/local/bin/mos-account /usr/local/bin/mos-ai-token /usr/local/bin/mos-sign-in /usr/local/bin/mos-start /usr/local/lib/mos/mos-api.sh \
  && chmod 0755 /usr/local/bin/mos-account /usr/local/bin/mos-ai-token /usr/local/bin/mos-sign-in /usr/local/bin/mos-start \
  && chmod 0644 /usr/local/lib/mos/mos-api.sh
# Memos's web app is inside its binary; an equal-length swap names the sign-on button the way every MOS app does.
RUN memos=/usr/local/memos/memos && size=$(wc -c < "$memos") \
  && sed -i 's/"continue-with":`Continue with {{provider}}`,/"continue-with":`Sign in with {{provider}}` ,/g' "$memos" \
  && [ "$(wc -c < "$memos")" = "$size" ] && ! grep -a -q 'Continue with {{provider}}' "$memos" \
  && grep -a -q '"continue-with":`Sign in with {{provider}}` ,' "$memos"

ENTRYPOINT ["/usr/local/bin/mos-start"]
