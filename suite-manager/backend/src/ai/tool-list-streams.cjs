'use strict';

const KEEPALIVE_MS = 25_000;
const LIST_CHANGED = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })}\n\n`;

// The event streams MCP clients hold open with a GET, on which MOS tells an assistant
// to list its tools again. Kept in memory: after a restart the assistant reconnects and lists anew.
class ToolListStreams {
  constructor({ keepaliveMs = KEEPALIVE_MS } = {}) {
    this.keepaliveMs = keepaliveMs;
    this.streams = new Set();
  }

  open(clientId, response) {
    response.writeHead(200, { 'Cache-Control': 'no-store', 'Content-Type': 'text/event-stream' });
    response.write(': open\n\n');
    const stream = { clientId, keepalive: setInterval(() => response.write(': keepalive\n\n'), this.keepaliveMs), response };
    this.streams.add(stream);
    response.on('close', () => {
      clearInterval(stream.keepalive);
      this.streams.delete(stream);
    });
  }

  // Without a client, every assistant is told, as when the tools themselves change.
  announce(clientId = null) {
    for (const stream of this.streams) {
      if (clientId === null || stream.clientId === clientId) stream.response.write(LIST_CHANGED);
    }
  }
}

module.exports = { ToolListStreams };
