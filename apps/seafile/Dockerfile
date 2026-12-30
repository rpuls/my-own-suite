FROM seafileltd/seafile-mc@sha256:b0c90832126bf432db908449f1bb450211e6bbf75a2193bab3399e2a9636eccf

# MOS wrapper: keep Seafile core behind the generated app route and patch
# proxy-facing Seahub settings plus declared document-editor integration config.
COPY entrypoint.sh /opt/seafile/entrypoint.sh
# Set the owner's password on the administrator Seafile made at init, and issue or revoke
# the AI tools' token; Suite Manager runs them in the running container.
COPY mos-account mos-ai-token /usr/local/bin/
COPY mos-seahub /usr/local/lib/mos/mos-seahub
# Seahub hardcodes its sign-on button label; MOS is its only sign-on, so name it the way every app does.
RUN login=$(ls /opt/seafile/seafile-server-*/seahub/seahub/templates/registration/login.html) \
  && sed -i 's|<button id="sso" class="btn btn-secondary btn-block">{% trans "Single Sign-On" %}</button>|<button id="sso" class="btn btn-secondary btn-block">Sign in with My Own Suite</button>|' "$login" \
  && grep -q '<button id="sso" class="btn btn-secondary btn-block">Sign in with My Own Suite</button>' "$login"
RUN sed -i 's/\r$//' /opt/seafile/entrypoint.sh /usr/local/bin/mos-account /usr/local/bin/mos-ai-token /usr/local/lib/mos/mos-seahub \
  && chmod +x /opt/seafile/entrypoint.sh \
  && chmod 0755 /usr/local/bin/mos-account /usr/local/bin/mos-ai-token /usr/local/lib/mos/mos-seahub

ENTRYPOINT ["/opt/seafile/entrypoint.sh"]
