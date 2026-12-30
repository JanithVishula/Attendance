// Runs the app on Vercel. vercel.json sends every /api/ address here, and Vercel serves public/ itself.
import { attachDatabasePool } from '@vercel/functions';
import { openDb } from '../server/db.js';
import { createApp } from '../server/app.js';

let app;
export default async function handler(req, res) {
  try {
    app ??= openDb(process.env.DATABASE_URL, { onPool: attachDatabasePool }).then((db) => createApp({ db }));
    const server = await app;
    const url = new URL(req.url, 'http://localhost');
    const route = url.searchParams.get('route'); // set by the rewrite in vercel.json
    if (route !== null) {
      url.searchParams.delete('route');
      req.url = `/api/${route}${url.search}`;
    }
    server.emit('request', req, res);
  } catch (e) {
    app = undefined; // try again on the next request
    console.error('Could not start:', process.env.DATABASE_URL ? e.message : 'DATABASE_URL is not set');
    res.writeHead(503, { 'Content-Type': 'application/json' }).end('{"error":"The site cannot reach its database. Try again in a minute."}');
  }
}
