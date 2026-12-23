/** The host served over HTTP: to phones by the desktop app, and to everyone by the cloud server. */
export {deviceGate} from './device-gate';
export {DeviceStore} from './devices';
export {
  createHttpServer,
  type Gate,
  type OAuthTokenProxy,
  PreviewTickets,
} from './http-server';
export {noAppHandlers} from './no-app';
export {
  assertSameOriginMutation,
  clearSessionCookieHeaders,
  HttpError,
  readForm,
  readJson,
  readRawBody,
  redirect,
  requestToken,
  send,
  sendHtml,
  sessionCookieHeader,
} from './respond';
export {showOnHost} from './show-on-host';
