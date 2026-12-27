// Discord status texts, sent without making playback wait for Discord or depend on it.

// For a one-off notice. Notices sent one after another keep their order, because discord.js
// queues the requests of a channel.
async function notify(message, text) {
  try {
    await message.reply(text);
  } catch (error) {
    console.warn('[Status] Could not send message:', error?.message);
  }
}

// The one message that reports a play request's progress. Updates are delivered in order, one at
// a time; those that became outdated while Discord was answering are never sent.
function createStatusMessage(message, trace) {
  let sent = null;
  let shown = null;
  let next; // Text to show, null to delete the message, or undefined when nothing is pending.
  let delivering = false;

  async function deliver() {
    if (delivering) return;
    delivering = true;
    while (next !== undefined) {
      const text = next;
      next = undefined;
      if (text === shown) continue;
      try {
        await trace.measure('discord_status', async () => {
          if (text === null) await sent?.delete?.();
          else if (sent?.edit) await sent.edit({ content: text });
          else sent = await message.reply(text);
        });
        shown = text;
      } catch (error) {
        console.warn('[Status] Could not update status message:', error?.message);
      }
    }
    delivering = false;
  }

  return {
    show(text) {
      next = text;
      deliver();
    },
    remove() {
      next = null;
      deliver();
    }
  };
}

module.exports = { createStatusMessage, notify };
