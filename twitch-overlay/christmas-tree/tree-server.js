#!/usr/bin/env node
'use strict';

// Tiny local-only server for the OBS browser source. No dependencies, no cloud.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const HOST = process.env.TREE_HOST || '127.0.0.1';
const PORT = Number(process.env.TREE_PORT || 7393);
const PAGE = path.join(__dirname, 'tree.html');
const ROSTER = path.join(__dirname, 'current-subs.txt');

const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, `http://${req.headers.host || 'localhost'}`).pathname;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Method not allowed');
  }
  if (pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end('ok');
  }
  if (pathname === '/api/current-subs') {
    return fs.readFile(ROSTER, 'utf8', (err, text) => {
      if (err && err.code !== 'ENOENT') {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ error: 'Could not read current-subs.txt' }));
      }
      const names = (text || '').split(/\r?\n/)
        .map(line => line.trim())
        .filter(line => line && !line.startsWith('#'))
        .map(line => line.slice(0, 24));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ names }));
    });
  }
  if (pathname !== '/' && pathname !== '/tree.html') {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Not found');
  }
  fs.readFile(PAGE, (err, html) => {
    if (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Could not read tree.html');
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer'
    });
    res.end(req.method === 'HEAD' ? undefined : html);
  });
});

server.listen(PORT, HOST, () => {
  const address = server.address();
  console.log(`Odinheim Christmas tree ready: http://${HOST}:${address.port}/`);
  console.log('Keep this window open while streaming. Stop it with Ctrl+C.');
});
server.on('error', (err) => {
  console.error(`Could not start Christmas tree server: ${err.message}`);
  process.exitCode = 1;
});
