# Paperless-ngx 3.5.1.
FROM ghcr.io/paperless-ngx/paperless-ngx@sha256:8508853b8a0f8394074260957d0be186c8c64f346973b24a7583de4580f306b9

# The upstream image ships Tesseract data for eng, deu, fra, ita and spa only.
# PAPERLESS_OCR_LANGUAGES installs further languages at every container start,
# which needs the network at runtime; baking Dutch in keeps every OCR language
# the install form offers working from the pinned image.
RUN apt-get update \
  && apt-get install -y --no-install-recommends tesseract-ocr-nld \
  && rm -rf /var/lib/apt/lists/*

# Make the owner the administrator, and issue or revoke the AI tools' token; Suite
# Manager runs them in the running container.
COPY mos-account mos-ai-token /usr/local/bin/
RUN sed -i 's/\r$//' /usr/local/bin/mos-account /usr/local/bin/mos-ai-token && chmod 0755 /usr/local/bin/mos-account /usr/local/bin/mos-ai-token

# Link the owner to "Sign in with My Own Suite" on installs made before it existed.
COPY mos-oidc-link /custom-cont-init.d/50-mos-oidc-link
RUN sed -i 's/\r$//' /custom-cont-init.d/50-mos-oidc-link && chmod 0755 /custom-cont-init.d/50-mos-oidc-link

# Paperless labels a sign-on button with the provider's bare name under "or sign in via"; MOS's reads as in every MOS app.
RUN login=/usr/src/paperless/src/documents/templates/account/login.html \
  && sed -i -e '/{% translate "or sign in via" %}/d' \
    -e 's|<button type="submit" class="btn btn-secondary">{{ provider.name }}</button>|<button type="submit" class="btn btn-secondary">Sign in with {{ provider.name }}</button>|' "$login" \
  && ! grep -q 'or sign in via' "$login" && grep -q '>Sign in with {{ provider.name }}</button>' "$login"
