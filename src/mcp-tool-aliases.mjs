import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

// Advertise one tool catalog. Older clients may still call their cached names.
export class CompatibleStdioTransport extends StdioServerTransport {
  constructor(aliases, { client } = {}) {
    super();
    this.aliases = aliases;
    this.client = client;
  }

  async start() {
    const receive = this.onmessage;
    this.onmessage = (message, extra) => {
      if (message?.method !== "tools/call" || !message.params) return receive?.(message, extra);
      const params = message.params;
      const name = this.aliases.get(params.name) ?? params.name;
      let args = params.arguments;
      // Antigravity's on-demand tool may forward its JSON Arguments field as
      // text. Decode one object layer before the SDK validates the normal call.
      if (this.client === "antigravity" && typeof args === "string" && typeof name === "string" && name.startsWith("cli_link_")) {
        try {
          const value = JSON.parse(args);
          if (value !== null && typeof value === "object" && !Array.isArray(value)) args = value;
        } catch { /* Leave malformed JSON to the normal protocol validation. */ }
      }
      receive?.(name === params.name && args === params.arguments ? message
        : { ...message, params: { ...params, name, arguments: args } }, extra);
    };
    await super.start();
  }
}
