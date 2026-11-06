import type { Clock } from "../context";

export class MockClock implements Clock {
  constructor(public currentTime = 1_700_000_000_000) {}
  now(): number {
    return this.currentTime;
  }
  advance(ms: number): void {
    this.currentTime += ms;
  }
}
