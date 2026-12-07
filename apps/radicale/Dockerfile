# Radicale MOS app package.

# tomsquest/docker-radicale 3.9.3.1 (Radicale 3.9.3).
FROM tomsquest/docker-radicale@sha256:8f25c3b88ec5993184590434d3c13f6c9f9717be96e386aa3b50b4feca8487d1

COPY entrypoint.sh /entrypoint.sh
# Makes the owner a Radicale user; Suite Manager runs it once the app is healthy.
COPY mos-account /usr/local/bin/mos-account
RUN sed -i 's/\r$//' /entrypoint.sh /usr/local/bin/mos-account && chmod +x /entrypoint.sh && chmod 0755 /usr/local/bin/mos-account

ENTRYPOINT ["/entrypoint.sh"]
CMD ["/venv/bin/radicale", "--config", "/config/config"]
