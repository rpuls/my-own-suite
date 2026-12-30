function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/gu, (character) => `&#${character.charCodeAt(0)};`);
}

function page({ body, title }) {
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="referrer" content="no-referrer">',
    `<title>${escapeHtml(title)}</title>`,
    '</head>',
    '<body style="margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;box-sizing:border-box;background:#061526;color:#eef4ff;font:16px/1.6 system-ui,sans-serif">',
    '<main style="max-width:460px">',
    `<h1 style="margin:0 0 8px;font-size:28px;line-height:1.2">${escapeHtml(title)}</h1>`,
    body,
    '</main>',
    '</body>',
    '</html>',
  ].join('\n');
}

const paragraph = (text) => `<p style="margin:0 0 12px;color:#b8c9de">${escapeHtml(text)}</p>`;

// Never echoes the request back beyond the provider's own short description.
function errorPage(out = {}, { secureOrigin = null } = {}) {
  const unknownApp = out.error === 'invalid_client' || out.error === 'invalid_redirect_uri';
  if (unknownApp && !secureOrigin) {
    return page({
      body: [paragraph('Sign in with My Own Suite turns on once your suite uses HTTPS. Until then, sign in with the app\'s own password.'),
        '<p style="margin:0"><a style="color:#7fd3a0" href="/suite-manager/settings#set-address">Set up HTTPS in Suite Manager</a></p>'].join('\n'),
      title: 'Sign in with the app\'s password',
    });
  }
  const description = unknownApp
    ? `Sign in with My Own Suite works when you open the app on your suite's secure address, ${secureOrigin}. Here, sign in with the app's own password.`
    : out.error_description || 'Something went wrong while signing you in.';
  const suiteManager = `${unknownApp ? secureOrigin : ''}/suite-manager/`;
  return page({
    body: [paragraph(description), `<p style="margin:0"><a style="color:#7fd3a0" href="${escapeHtml(suiteManager)}">Open Suite Manager</a></p>`].join('\n'),
    title: 'Could not sign you in',
  });
}

// Submitting the provider's confirmation form straight away signs out only the app
// that asked; MOS itself stays signed in.
function signedOutPage({ autoSubmitForm = '', client = null }) {
  if (autoSubmitForm) {
    return page({
      body: [paragraph('Signing you out of this app…'), autoSubmitForm,
        '<script>document.forms[0].submit()</script>'].join('\n'),
      title: 'Signing out',
    });
  }
  const backToApp = client?.clientUri && client?.clientName
    ? `<p style="margin:0"><a style="color:#7fd3a0" href="${escapeHtml(client.clientUri)}">Back to ${escapeHtml(client.clientName)}</a></p>`
    : '';
  return page({ body: [paragraph(`You are signed out of ${client?.clientName || 'the app'}. You are still signed in to My Own Suite.`), backToApp].join('\n'), title: 'Signed out' });
}

module.exports = { errorPage, escapeHtml, signedOutPage };
