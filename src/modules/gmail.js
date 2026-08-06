const { z } = require('zod');
const { google } = require('googleapis');
const env = require('../config/env');

/**
 * Every module follows this same shape so the core router/flow-runner
 * never needs provider-specific logic:
 *   { provider, requiredScopes, actions: { name: { inputSchema, outputSchema, handler } },
 *     triggers: { name: { outputSchema, poll } } }
 *
 * handler({ connection, input }) -> plain JS object (the action's output)
 * connection = decrypted { accessToken, refreshToken, expiresAt, ... }
 */

function getOAuthClient(connection) {
  const client = new google.auth.OAuth2(env.google.clientId, env.google.clientSecret, env.google.redirectUri);
  client.setCredentials({
    access_token: connection.accessToken,
    refresh_token: connection.refreshToken,
  });
  return client;
}

function gmailClient(connection) {
  return google.gmail({ version: 'v1', auth: getOAuthClient(connection) });
}

module.exports = {
  provider: 'google',
  // gmail.readonly (restricted, requires CASA) removed on purpose - this
  // app no longer reads the inbox directly. Inbound lead capture is handled
  // upstream by a Gmail -> Google Sheets Zap; this module only sends mail.
  requiredScopes: [
    'https://www.googleapis.com/auth/gmail.send',
  ],

  actions: {
    sendMail: {
      inputSchema: z.object({
        to: z.string().email(),
        subject: z.string(),
        body: z.string(),
      }),
      outputSchema: z.object({ messageId: z.string() }),
      handler: async ({ connection, input }) => {
        const gmail = gmailClient(connection);
        const raw = makeRawMessage({ to: input.to, subject: input.subject, body: input.body });
        const res = await gmail.users.messages.send({ userId: 'me', requestBody: { raw } });
        return { messageId: res.data.id };
      },
    },

    createDraft: {
      inputSchema: z.object({
        to: z.string().email(),
        subject: z.string(),
        body: z.string(),
      }),
      outputSchema: z.object({ draftId: z.string() }),
      handler: async ({ connection, input }) => {
        const gmail = gmailClient(connection);
        const raw = makeRawMessage({ to: input.to, subject: input.subject, body: input.body });
        const res = await gmail.users.drafts.create({ userId: 'me', requestBody: { message: { raw } } });
        return { draftId: res.data.id };
      },
    },

    reply: {
      inputSchema: z.object({
        threadId: z.string(),
        to: z.string().email(),
        subject: z.string(),
        body: z.string(),
      }),
      outputSchema: z.object({ messageId: z.string() }),
      handler: async ({ connection, input }) => {
        const gmail = gmailClient(connection);
        const raw = makeRawMessage({ to: input.to, subject: input.subject, body: input.body });
        const res = await gmail.users.messages.send({
          userId: 'me',
          requestBody: { raw, threadId: input.threadId },
        });
        return { messageId: res.data.id };
      },
    },

  },

  // No triggers here anymore - newMail (inbox polling) required
  // gmail.readonly. Inbound lead capture now comes in via a Sheets
  // rowChange webhook trigger (see sheets.js) fed by an external
  // Gmail -> Sheets Zap, so this module stays send-only.
};

function makeRawMessage({ to, subject, body }) {
  const message = [`To: ${to}`, `Subject: ${subject}`, '', body].join('\n');
  return Buffer.from(message).toString('base64url');
}
