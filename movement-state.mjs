export class MovementState {
  positions = null;
  events = [];
  crossings = new Map();

  // Pipe replies and subscription events use independent connections. Retain the
  // before-image briefly if a snapshot overtook a move notification.
  before(terminal, current, now = Date.now()) {
    const old = this.positions?.get(terminal);
    if (!current.above) {
      this.crossings.delete(terminal);
      return old;
    }
    if (old?.below) this.crossings.set(terminal, { old, until: now + 5000 });
    const crossing = this.crossings.get(terminal);
    if (crossing && crossing.until >= now) return crossing.old;
    this.crossings.delete(terminal);
    return old;
  }

  record(event) {
    this.events.push(event);
  }

  take() {
    return this.events.splice(0);
  }

  settle(positions) {
    for (const id of this.crossings.keys()) if (!positions.has(id)) this.crossings.delete(id);
    // A drag arriving during preflight/layout still needs its pre-drag baseline.
    if (!this.events.length) this.positions = positions;
  }
}
