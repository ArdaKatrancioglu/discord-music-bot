const { NOOP_TRACE } = require('./perfService');

// The progress reply of one play request. Callers never wait for Discord: updates run one at a
// time in order, and only the newest content is sent when several arrive meanwhile.
class StatusMessage {
  constructor(message, trace = NOOP_TRACE) {
    this.message = message;
    this.trace = trace.background();
    this.sent = null;
    this.shown = null;
    this.wanted = null;
    this.closed = false;
    this.work = Promise.resolve();
    this.running = false;
  }

  show(content) {
    if (!this.closed) this.update(content);
  }

  // Ends the status with a last message, or removes it. Later updates are ignored.
  close(content = null) {
    if (this.closed) return;
    this.closed = true;
    this.update(content);
  }

  settled() {
    return this.work;
  }

  update(content) {
    this.wanted = content;
    if (this.running) return;
    this.running = true;
    this.work = this.drain();
  }

  async drain() {
    while (this.wanted !== this.shown) {
      const content = this.wanted;
      try {
        await this.trace.measure('discord_status', () => this.send(content));
      } catch (error) {
        console.warn('[Status] Could not update the status message:', error.message);
      }
      this.shown = content;
    }
    this.running = false;
  }

  async send(content) {
    if (content === null) {
      const { sent } = this;
      this.sent = null;
      await sent?.delete?.();
    } else if (this.sent?.edit) {
      try {
        await this.sent.edit({ content });
      } catch (error) {
        // The result must still be reported when the progress message was deleted.
        if (!this.closed) throw error;
        this.sent = await this.message.reply(content);
      }
    } else {
      this.sent = await this.message.reply(content);
    }
  }
}

module.exports = { StatusMessage };
