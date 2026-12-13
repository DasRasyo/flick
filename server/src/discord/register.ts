// Registers the slash commands: `npm run discord:register`.
// Needs DISCORD_TOKEN and DISCORD_APP_ID; DISCORD_GUILD_ID registers to one
// server only (instant, good for testing) instead of globally.

import { REST, Routes } from "discord.js";
import { commandDefinitions } from "./commands.js";

const token = process.env.DISCORD_TOKEN;
const appId = process.env.DISCORD_APP_ID;
const guildId = process.env.DISCORD_GUILD_ID;
if (!token || !appId) {
  console.error("Set DISCORD_TOKEN and DISCORD_APP_ID (see .env.example).");
  process.exit(1);
}
const rest = new REST({ version: "10" }).setToken(token);
const route = guildId ? Routes.applicationGuildCommands(appId, guildId) : Routes.applicationCommands(appId);
const body = commandDefinitions();
await rest.put(route, { body });
console.log(`Registered ${body.length} commands (${body.map((c) => c.name).join(", ")}) ${guildId ? "in one server" : "globally"}.`);
