const { parseCookies, sessionTokenFrom } = require('../server/cookies.cjs');
const { isHttpsRequest } = require('../server/request.cjs');
const { createAdapterFactory } = require('./oidc-adapter.cjs');
const { OIDC_PATH } = require('./oidc-clients.cjs');
const { errorPage, signedOutPage } = require('./oidc-pages.cjs');

const SUITE_MANAGER_SIGN_IN = '/suite-manager/';
const INTERACTION_PREFIX = `${OIDC_PATH}/interaction/`;
const SCOPES = ['openid', 'email', 'profile', 'groups'];
const OWNER_GROUP = 'mos-owner';
const AUTHORIZATION_PATH = `${OIDC_PATH}/auth`;

// Every MOS app starts with a GET and reads the code from the query; nothing else is offered.
function isPlainAuthorization(request, url) {
  const mode = url.searchParams.get('response_mode');
  return request.method === 'GET' && (!mode || mode === 'query');
}

// The provider's router ignores case and a trailing slash, so this check must too.
function isRoute(pathname, route) {
  return pathname.toLowerCase().replace(/\/+$/u, '') === route;
}

function signInRedirect(uid) {
  return `${SUITE_MANAGER_SIGN_IN}?continue=${encodeURIComponent(`${INTERACTION_PREFIX}${uid}`)}`;
}

// The provider's own session may outlive the MOS one; this check makes every
// authorization ask again whenever the owner is not signed in to MOS right now.
function mosSessionPolicy({ Check, base }, isOwnerSignedIn) {
  const policy = base();
  policy.get('login').checks.unshift(new Check(
    'mos_session',
    'Sign in to My Own Suite first',
    (ctx) => (isOwnerSignedIn(ctx.req) ? Check.NO_NEED_TO_PROMPT : Check.REQUEST_PROMPT),
  ));
  return policy;
}

class OidcProviderService {
  constructor({ clients, logger = null, now = () => Date.now(), owner, setup, state }) {
    this.clients = clients;
    this.logger = logger;
    this.owner = owner;
    this.setup = setup;
    this.state = state;
    this.adapter = createAdapterFactory({ findClient: (clientId) => clients.find(clientId), now });
    this.built = null;
  }

  isOwnerSignedIn(request) {
    const token = sessionTokenFrom(parseCookies(request.headers.cookie), isHttpsRequest(request));
    return this.setup.status(token).status === 'signed-in';
  }

  ownerClaims() {
    const owner = this.owner();
    return {
      email: owner.email,
      // MOS never sent the owner a confirmation mail; apps link by subject, not by this address.
      email_verified: false,
      groups: [OWNER_GROUP],
      name: owner.name,
      preferred_username: owner.email.split('@')[0],
      sub: this.state.subject,
    };
  }

  async findAccount(accountId) {
    if (accountId !== this.state.subject || !this.owner()) return undefined;
    return { accountId, claims: async () => this.ownerClaims() };
  }

  // MOS's own clients are first-party: the owner chose each app, so no consent screen.
  async loadExistingGrant(ctx) {
    const { Grant } = ctx.oidc.provider;
    const clientId = ctx.oidc.client.clientId;
    const existingId = ctx.oidc.result?.consent?.grantId || ctx.oidc.session.grantIdFor(clientId);
    const grant = (existingId && await Grant.find(existingId)) || new Grant({ accountId: ctx.oidc.session.accountId, clientId });
    grant.addOIDCScope(SCOPES.join(' '));
    await grant.save();
    ctx.oidc.session.grantIdFor(clientId, grant.jti);
    return grant;
  }

  async build(issuer) {
    const { default: Provider, interactionPolicy } = await import('oidc-provider');
    const provider = new Provider(issuer, {
      adapter: this.adapter,
      claims: { email: ['email', 'email_verified'], groups: ['groups'], openid: ['sub'], profile: ['name', 'preferred_username'] },
      // Apps differ in where they read claims; carrying them in the ID token too spares a userinfo call.
      conformIdTokenClaims: false,
      cookies: {
        keys: this.state.cookieKeys,
        long: { httpOnly: true, sameSite: 'lax', signed: true },
        names: { interaction: 'mos_oidc_interaction', resume: 'mos_oidc_resume', session: 'mos_oidc_session' },
        short: { httpOnly: true, sameSite: 'lax', signed: true },
      },
      features: {
        devInteractions: { enabled: false },
        rpInitiatedLogout: {
          enabled: true,
          logoutSource: async (ctx, form) => { ctx.body = signedOutPage({ autoSubmitForm: form }); },
          postLogoutSuccessSource: async (ctx) => { ctx.body = signedOutPage({ client: ctx.oidc?.client }); },
        },
      },
      findAccount: (ctx, accountId) => this.findAccount(accountId),
      interactions: {
        policy: mosSessionPolicy(interactionPolicy, (request) => this.isOwnerSignedIn(request)),
        url: (ctx, interaction) => `${INTERACTION_PREFIX}${interaction.uid}`,
      },
      jwks: { keys: [this.state.signingKey] },
      loadExistingGrant: (ctx) => this.loadExistingGrant(ctx),
      pkce: { required: (ctx, client) => this.clients.requiresPkce(client.clientId) },
      renderError: async (ctx, out) => {
        ctx.type = 'html';
        ctx.body = errorPage(out, { secureOrigin: this.clients.secureOrigin() });
      },
      responseTypes: ['code'],
      scopes: SCOPES,
      ttl: {
        AccessToken: 60 * 60,
        AuthorizationCode: 60,
        Grant: 14 * 24 * 60 * 60,
        IdToken: 60 * 60,
        Interaction: 10 * 60,
        Session: 14 * 24 * 60 * 60,
      },
    });
    provider.proxy = true;
    provider.on('server_error', (ctx, error) => this.logger?.warn('oidc-server-error', { error }));
    return { callback: provider.callback(), issuer, provider };
  }

  forgetClient(clientId) {
    this.adapter.forgetClient(clientId);
  }

  // The issuer follows the recorded address, so a move to a domain rebuilds it.
  async current() {
    const issuer = this.clients.issuer();
    if (this.built?.issuer !== issuer) this.built = await this.build(issuer);
    return this.built;
  }

  async finishInteraction(request, response, provider) {
    const details = await provider.interactionDetails(request, response);
    if (!this.isOwnerSignedIn(request)) {
      response.writeHead(303, { 'Cache-Control': 'no-store', Location: signInRedirect(details.uid) });
      response.end();
      return;
    }
    const result = details.prompt.name === 'login'
      ? { login: { accountId: this.state.subject } }
      : { consent: { grantId: await this.grantFor(details, provider) } };
    await provider.interactionFinished(request, response, result, { mergeWithLastSubmission: true });
  }

  async grantFor(details, provider) {
    const grant = (details.grantId && await provider.Grant.find(details.grantId))
      || new provider.Grant({ accountId: details.session.accountId, clientId: details.params.client_id });
    grant.addOIDCScope(SCOPES.join(' '));
    return grant.save();
  }

  async handle(request, response) {
    const { callback, provider } = await this.current();
    const url = new URL(request.url || '/', 'http://localhost');
    const path = url.pathname;
    // Caddy owns the host; a forwarded one would only steer the endpoint URLs the provider prints.
    delete request.headers['x-forwarded-host'];
    if (isRoute(path, AUTHORIZATION_PATH) && !isPlainAuthorization(request, url)) {
      response.writeHead(400, { 'Cache-Control': 'no-store', 'Content-Type': 'text/html; charset=utf-8' });
      response.end(errorPage({ error: 'invalid_request', error_description: 'Apps sign in with a plain link that returns the code in the address.' }));
      return;
    }
    if (request.method === 'GET' && path.startsWith(INTERACTION_PREFIX)) {
      try {
        await this.finishInteraction(request, response, provider);
      } catch (error) {
        this.logger?.warn('oidc-interaction-failed', { error });
        response.writeHead(400, { 'Cache-Control': 'no-store', 'Content-Type': 'text/html; charset=utf-8' });
        response.end(errorPage({ error: 'interaction_expired', error_description: 'This sign-in took too long or was already used. Go back to the app and start again.' }));
      }
      return;
    }
    request.originalUrl = request.url;
    request.url = request.url.slice(OIDC_PATH.length) || '/';
    callback(request, response);
  }
}

function isOidcPath(pathname) {
  return pathname === OIDC_PATH || pathname.startsWith(`${OIDC_PATH}/`);
}

module.exports = { OWNER_GROUP, OidcProviderService, SCOPES, isOidcPath, signInRedirect };
