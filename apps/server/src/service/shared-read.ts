/**
 * 大勢が同時に求める同じ読み取りを、まとめて1回で済ませる。
 * 実行中のものには加わらず、次の1回を待つ。求めた時点より後に読み始めるため、自分の変更が抜けた古い結果を受け取ることはない
 */
export class SharedReads<T> {
  private readonly active = new Map<string, { running: Promise<T>; next?: Promise<T> }>()

  read(key: string, work: () => Promise<T>): Promise<T> {
    const now = this.active.get(key)
    if (!now) return this.start(key, work)
    return now.next ??= now.running.then(() => {}, () => {}).then(() => this.start(key, work))
  }
  private start(key: string, work: () => Promise<T>): Promise<T> {
    const entry: { running: Promise<T>; next?: Promise<T> } = { running: work() }
    this.active.set(key, entry)
    const done = (): void => { if (!entry.next && this.active.get(key) === entry) this.active.delete(key) }
    entry.running.then(done, done)
    return entry.running
  }
}
