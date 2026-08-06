const { z } = require('zod');
const { google } = require('googleapis');
const env = require('../config/env');

/**
 * Same contract as gmail.js: { provider, requiredScopes, actions, triggers }.
 */

function getOAuthClient(connection) {
  const client = new google.auth.OAuth2(env.google.clientId, env.google.clientSecret, env.google.redirectUri);
  client.setCredentials({
    access_token: connection.accessToken,
    refresh_token: connection.refreshToken,
  });
  return client;
}

function calendarClient(connection) {
  return google.calendar({ version: 'v3', auth: getOAuthClient(connection) });
}

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/; // YYYY-MM-DD
const DATE_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/; // RFC3339

const eventTimeSchema = z.object({
  dateTime: z.string().regex(DATE_TIME_RE, 'dateTime must be RFC3339, e.g. 2026-07-15T09:00:00-07:00').optional(),
  date: z.string().regex(DATE_ONLY_RE, 'date must be YYYY-MM-DD, e.g. 2026-07-15').optional(),
  timeZone: z.string().optional(),
}).refine((v) => v.dateTime || v.date, { message: 'Provide either dateTime or date' })
  .refine((v) => !(v.dateTime && v.date), { message: 'Provide only one of dateTime or date, not both' });

module.exports = {
  provider: 'google',
  // Note: previously also requested the restricted 'drive' scope, but
  // nothing in this module calls the Drive API - calendarList.list() below
  // only needs calendar.readonly. Dropped as unused.
  requiredScopes: [
    'https://www.googleapis.com/auth/calendar.events',
    'https://www.googleapis.com/auth/calendar.readonly',
  ],

  actions: {
    listCalendars: {
      inputSchema: z.object({}),
      outputSchema: z.object({ calendars: z.array(z.any()) }),
      handler: async ({ connection }) => {
        const calendar = calendarClient(connection);
        const res = await calendar.calendarList.list();
        return { calendars: (res.data.items || []).map(c => ({ id: c.id, name: c.summary, accessRole: c.accessRole })) };
      },
    },

    // Resource loader for calendar dropdown - returns same data but named for UI consistency
    getCalendars: {
      inputSchema: z.object({}),
      outputSchema: z.object({ options: z.array(z.object({ value: z.string(), label: z.string() })) }),
      handler: async ({ connection }) => {
        const calendar = calendarClient(connection);
        const res = await calendar.calendarList.list();
        const options = (res.data.items || []).map(c => ({ value: c.id, label: c.summary }));
        return { options };
      },
    },

    listEvents: {
      inputSchema: z.object({
        calendarId: z.string().optional().default('primary'),
        timeMin: z.string().optional(), // RFC3339; defaults to now
        timeMax: z.string().optional(),
        maxResults: z.number().int().min(1).max(50).optional().default(10),
        query: z.string().optional(),
      }),
      outputSchema: z.object({ events: z.array(z.any()) }),
      handler: async ({ connection, input }) => {
        const calendar = calendarClient(connection);
        const res = await calendar.events.list({
          calendarId: input.calendarId,
          timeMin: input.timeMin || new Date().toISOString(),
          timeMax: input.timeMax,
          maxResults: input.maxResults,
          q: input.query,
          singleEvents: true,
          orderBy: 'startTime',
        });
        return { events: res.data.items || [] };
      },
    },

    createEvent: {
      inputSchema: z.object({
        calendarId: z.string().optional().default('primary'),
        summary: z.string(),
        description: z.string().optional(),
        location: z.string().optional(),
        start: eventTimeSchema,
        end: eventTimeSchema,
        attendees: z.array(z.string().email()).optional().default([]),
        addMeetLink: z.boolean().optional().default(false),
      }),
      outputSchema: z.object({ eventId: z.string(), htmlLink: z.string().optional(), meetLink: z.string().optional() }),
      handler: async ({ connection, input }) => {
        const calendar = calendarClient(connection);
        const res = await calendar.events.insert({
          calendarId: input.calendarId,
          conferenceDataVersion: input.addMeetLink ? 1 : 0,
          requestBody: {
            summary: input.summary,
            description: input.description,
            location: input.location,
            start: input.start,
            end: input.end,
            attendees: input.attendees.map((email) => ({ email })),
            ...(input.addMeetLink ? {
              conferenceData: {
                createRequest: {
                  requestId: `meet-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
                  conferenceSolutionKey: { type: 'hangoutsMeet' },
                },
              },
            } : {}),
          },
        });
        return { eventId: res.data.id, htmlLink: res.data.htmlLink, meetLink: res.data.hangoutLink };
      },
    },

    updateEvent: {
      inputSchema: z.object({
        calendarId: z.string().optional().default('primary'),
        eventId: z.string(),
        summary: z.string().optional(),
        description: z.string().optional(),
        location: z.string().optional(),
        start: eventTimeSchema.optional(),
        end: eventTimeSchema.optional(),
        addMeetLink: z.boolean().optional(),
      }),
      outputSchema: z.object({ success: z.boolean(), meetLink: z.string().optional() }),
      handler: async ({ connection, input }) => {
        const calendar = calendarClient(connection);
        const { calendarId, eventId, addMeetLink, ...patch } = input;
        if (addMeetLink) {
          patch.conferenceData = {
            createRequest: {
              requestId: `meet-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
              conferenceSolutionKey: { type: 'hangoutsMeet' },
            },
          };
        }
        const res = await calendar.events.patch({
          calendarId,
          eventId,
          conferenceDataVersion: addMeetLink ? 1 : 0,
          requestBody: patch,
        });
        return { success: true, meetLink: res.data.hangoutLink };
      },
    },

    deleteEvent: {
      inputSchema: z.object({
        calendarId: z.string().optional().default('primary'),
        eventId: z.string(),
      }),
      outputSchema: z.object({ success: z.boolean() }),
      handler: async ({ connection, input }) => {
        const calendar = calendarClient(connection);
        await calendar.events.delete({ calendarId: input.calendarId, eventId: input.eventId });
        return { success: true };
      },
    },
  },

  triggers: {
    // Polling-based: pulls events updated since the last check via updatedMin.
    updatedEvent: {
      outputSchema: z.object({ events: z.array(z.any()) }),
      poll: async ({ connection, lastCheckedAt }) => {
        const calendar = calendarClient(connection);
        const res = await calendar.events.list({
          calendarId: 'primary',
          updatedMin: new Date(lastCheckedAt).toISOString(),
          singleEvents: true,
          showDeleted: true,
          maxResults: 50,
        });
        return { events: res.data.items || [] };
      },
    },
  },
};
