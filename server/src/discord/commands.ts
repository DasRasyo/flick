// Slash command definitions (registered with `npm run discord:register`).

import { InteractionContextType, SlashCommandBuilder } from "discord.js";

const both = [InteractionContextType.Guild, InteractionContextType.BotDM] as const;

export function commandDefinitions() {
  return [
    new SlashCommandBuilder()
      .setName("flick")
      .setDescription("Send GNOT to someone in this server")
      .setContexts(InteractionContextType.Guild)
      .addUserOption((o) =>
        o
          .setName("user")
          .setDescription("Who receives the GNOT")
          .setRequired(true),
      )
      .addStringOption((o) =>
        o
          .setName("amount")
          .setDescription("Amount in GNOT, e.g. 5 or 0.5")
          .setRequired(true)
          .setMaxLength(40),
      )
      .addStringOption((o) =>
        o
          .setName("note")
          .setDescription("Optional note (about 140 characters; emoji count more)")
          .setMaxLength(140),
      ),
    new SlashCommandBuilder()
      .setName("claim")
      .setDescription("See and collect Flicks sent to you")
      .setContexts(...both),
    new SlashCommandBuilder()
      .setName("link")
      .setDescription("Set or change your receiving address")
      .setContexts(...both),
    new SlashCommandBuilder()
      .setName("request")
      .setDescription("Get a payment link to share")
      .setContexts(...both)
      .addStringOption((o) =>
        o
          .setName("amount")
          .setDescription("Amount in GNOT, e.g. 5")
          .setRequired(true)
          .setMaxLength(40),
      )
      .addStringOption((o) =>
        o
          .setName("note")
          .setDescription("Optional note (about 140 characters; emoji count more)")
          .setMaxLength(140),
      ),
    new SlashCommandBuilder()
      .setName("stats")
      .setDescription("Flick totals, read from the chain")
      .setContexts(...both),
    new SlashCommandBuilder()
      .setName("help")
      .setDescription("How Flick works")
      .setContexts(...both),
  ].map((c) => c.toJSON());
}
