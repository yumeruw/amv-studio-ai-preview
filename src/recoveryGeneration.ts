/** Invalidates asynchronous recovery results when their owning project changes. */
export class RecoveryGeneration {
  private value = 0;
  private suspended = false;

  current(): number {
    return this.value;
  }

  invalidate(): void {
    this.value += 1;
  }

  clearBinding(): void {
    this.invalidate();
    this.resume();
  }

  suspend(): void {
    this.suspended = true;
  }

  resume(): void {
    this.suspended = false;
  }

  isSuspended(): boolean {
    return this.suspended;
  }

  isCurrent(generation: number): boolean {
    return generation === this.value;
  }
}
