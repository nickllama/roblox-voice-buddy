import fs from "node:fs";

/**
 * The parent's standing "yes" to publishing the current game. It is given once, from the publish question
 * in the panel ("Allow this game"), and lets Robo publish and update the same game without asking again.
 * It ends with "New game" or the panel's "Revoke" button. Kept in workspace/publish.json across restarts.
 */
export class PublishPermission {
  private state: { allowedAt: number } | null = null;

  constructor(private file: string) {
    try {
      const j = JSON.parse(fs.readFileSync(file, "utf8"));
      if (typeof j?.allowedAt === "number") this.state = { allowedAt: j.allowedAt };
    } catch { /* no file yet: not allowed */ }
  }

  get allowed(): boolean { return this.state !== null; }
  get allowedAt(): number | null { return this.state?.allowedAt ?? null; }

  allow(now = Date.now()): void {
    this.state = { allowedAt: now };
    this.save();
  }

  revoke(): void {
    if (!this.state) return;
    this.state = null;
    this.save();
  }

  private save(): void {
    try {
      if (this.state) fs.writeFileSync(this.file, JSON.stringify(this.state));
      else fs.rmSync(this.file, { force: true });
    } catch { /* the permission still holds in memory until restart */ }
  }
}
