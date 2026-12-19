const { searchIcons } = require('../../homepage/dashboard-icons.cjs');
const { fileResponse, jsonResponse } = require('../responses.cjs');

const CUSTOMIZE = 'Sign in to customize Homepage.';
// The art comes from a third party, so it is an image here and never a page that runs.
const ICON_HEADERS = {
  'Cache-Control': 'private, max-age=86400',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  'X-Content-Type-Options': 'nosniff',
};

function customizeRoutes({ dashboardIcons, homepageConfig }) {
  const post = (path, operation) => ({
    method: 'POST',
    path,
    signIn: CUSTOMIZE,
    bodyLimit: 600 * 1024,
    handler: async ({ body, response }) => {
      const input = await body();
      jsonResponse(response, 200, await operation(input));
    },
  });
  return [
    {
      method: 'GET',
      path: '/customize/status',
      signIn: CUSTOMIZE,
      handler: async ({ response }) => {
        jsonResponse(response, 200, await homepageConfig.status());
      },
    },
    post('/customize/file/read', (input) => homepageConfig.read(input)),
    post('/customize/file/validate', (input) => homepageConfig.validate(input)),
    post('/customize/file/apply', (input) => homepageConfig.apply(input)),
    post('/customize/add-link', (input) => homepageConfig.add(input, false)),
    post('/customize/add-home-service', (input) => homepageConfig.add(input, true)),
    post('/customize/home-service-preview', (input) => homepageConfig.previewHomeService(input)),
    {
      method: 'GET',
      path: '/customize/icons',
      signIn: CUSTOMIZE,
      handler: async ({ response, url }) => {
        jsonResponse(response, 200, { icons: searchIcons(url.searchParams.get('q')) });
      },
    },
    {
      method: 'GET',
      pattern: /^\/customize\/icons\/([^/]+)$/u,
      signIn: CUSTOMIZE,
      handler: async ({ params: [id], response }) => {
        fileResponse(response, await dashboardIcons.file(id), ICON_HEADERS);
      },
    },
    {
      method: 'GET',
      path: '/customize/history',
      signIn: CUSTOMIZE,
      handler: async ({ response }) => {
        jsonResponse(response, 200, homepageConfig.history());
      },
    },
    post('/customize/history/restore', (input) => homepageConfig.restore(input?.id, { actor: 'You', confirmAddresses: input?.confirmAddresses === true })),
    post('/customize/history/delete', (input) => homepageConfig.deleteCheckpoint(input?.id)),
    post('/customize/history/keep-current', () => homepageConfig.keepOnlyCurrent()),
    // Anything else under /customize/ asks for a session before it is not found.
    {
      pattern: /^\/customize\//u,
      signIn: CUSTOMIZE,
      handler: async ({ response }) => {
        jsonResponse(response, 404, { error: 'Not found.' });
      },
    },
  ];
}

module.exports = { customizeRoutes };
