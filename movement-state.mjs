export class MovementState {
  positions = null;
  events = [];

  record(event) {
    this.events.push(event);
  }

  take() {
    return this.events.splice(0);
  }

  settle(positions) {
    // A drag arriving during preflight/layout still needs its pre-drag baseline.
    if (!this.events.length) this.positions = positions;
  }
}
