import { NoteTree, commitment, nullifier, unpackDigest, type Note } from "../spend/note.js";
import { POOL_DEPTH, digestHex } from "../spend/pool.js";
import { openNote, type MemoContext } from "./memo.js";
import type { ShieldKeys } from "./keys.js";

/**
 * Follows a ShieldPool from its events and keeps what one wallet needs:
 *   - a mirror of the note tree (every commitment, in order), to prove membership and the next insertion;
 *   - the notes this wallet owns, found by trial-decrypting every memo with its viewing key;
 *   - which of them are spent, from the pool's Nullified events.
 *
 * Feed events in index order. The mirror's root must equal the pool's `root()` before proving: `inSync` checks it.
 */

export interface CommitmentEvent {
  index: number;
  commitment: string; // bytes32 hex
  memo: Uint8Array;
}

export interface OwnedNote {
  index: number;
  note: Note;
  commitment: string;
  nullifier: string;
  spent: boolean;
}

export class ShieldScanner {
  readonly tree = new NoteTree(POOL_DEPTH);
  private readonly owned: OwnedNote[] = [];
  private readonly mine = new Set<string>(); // commitments already credited
  private readonly spentSet = new Set<string>();

  constructor(
    readonly keys: ShieldKeys,
    readonly ctx: MemoContext,
  ) {}

  /** Number of leaves seen: the index the next event must have. */
  get size(): number {
    return this.tree.size;
  }

  async addCommitments(events: CommitmentEvent[]): Promise<void> {
    const sorted = [...events].sort((a, b) => a.index - b.index);
    for (const e of sorted) {
      if (e.index < this.tree.size) continue; // already seen
      if (e.index !== this.tree.size) throw new Error(`missing pool events: expected leaf ${this.tree.size}, got ${e.index}`);
      const cm = unpackDigest(BigInt(e.commitment));
      this.tree.insert(cm);
      const hex = digestHex(cm);
      // A sender can make two notes with one commitment; only one can ever be spent, so credit it once.
      if (this.mine.has(hex)) continue;
      const note = await openNote(this.keys, e.memo, cm, this.ctx);
      if (!note) continue;
      this.mine.add(hex);
      const nf = digestHex(nullifier(commitment(note), this.keys.sk));
      this.owned.push({ index: e.index, note, commitment: hex, nullifier: nf, spent: this.spentSet.has(nf) });
    }
  }

  addNullifiers(nullifiers: Iterable<string>): void {
    for (const raw of nullifiers) {
      const nf = raw.toLowerCase();
      this.spentSet.add(nf);
      for (const o of this.owned) if (o.nullifier === nf) o.spent = true;
    }
  }

  /** Whether the mirror matches the pool's current root (pass `root()` from the contract). */
  inSync(poolRoot: string): boolean {
    return this.rootHex() === poolRoot.toLowerCase();
  }

  /** The mirror's root, as the pool stores it. */
  rootHex(): string {
    return digestHex(this.tree.root);
  }

  /** Whether the pool has recorded this nullifier (from the Nullified events fed in so far). */
  isSpent(nf: string): boolean {
    return this.spentSet.has(nf.toLowerCase());
  }

  notes(): OwnedNote[] {
    return this.owned.map((o) => ({ ...o }));
  }

  /** Unspent notes with a value, largest first. */
  unspent(): OwnedNote[] {
    return this.owned.filter((o) => !o.spent && o.note.value > 0n).sort((a, b) => (b.note.value > a.note.value ? 1 : b.note.value < a.note.value ? -1 : 0));
  }

  /** Spendable balance in note units (1 gwei). */
  balance(): bigint {
    return this.unspent().reduce((s, o) => s + o.note.value, 0n);
  }
}
