import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'

export interface Stored { sizeBytes: number; sha256: string; /** 種類を見分けるための先頭 */ head: Buffer }
/** 証跡の保存先。将来オブジェクトストレージなどへ替えられるよう、ここだけに閉じる */
export interface ArtifactStore {
  /** 上限を超えたら TooLargeError。途中の失敗では何も残さない */
  put(key: string, body: ReadableStream<Uint8Array>, maxBytes: number): Promise<Stored>
  /** ないときは undefined */
  open(key: string): Promise<ReadableStream<Uint8Array> | undefined>
  /** ないときも失敗にしない */
  remove(key: string): Promise<void>
  /** 取り込みの途中で止まって残った、書きかけのファイルを消す。戻り値は件数 */
  removeUnfinished(olderThanMs: number): Promise<number>
  /** 保存している全てのファイル */
  files(): AsyncIterable<{ key: string; modifiedAt: Date; sizeBytes: number }>
  exists(key: string): Promise<boolean>
  /** 保存先がつながっていなければ失敗する */
  check(): Promise<void>
}
export class TooLargeError extends Error {}

/** ないことだけを「ない」と扱う。読めない・つながらないことを、ないことにしない */
const absent = (err: NodeJS.ErrnoException): undefined => {
  if (err.code === 'ENOENT') return undefined
  throw err
}
const ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
/** PVC などのディレクトリ。名前はサーバーが決めたIDだけを使い、外部の文字列を含めない */
export class FileArtifactStore implements ArtifactStore {
  constructor(private readonly root: string) {}
  private path(key: string): string {
    if (!/^[0-9a-f-]{36}\/[0-9a-f-]{36}$/.test(key)) throw new Error('invalid artifact key')
    return join(this.root, key)
  }

  async put(key: string, body: ReadableStream<Uint8Array>, maxBytes: number): Promise<Stored> {
    const path = this.path(key)
    const temporary = `${path}.${process.pid}.part`
    await mkdir(dirname(path), { recursive: true })
    const file = await open(temporary, 'w', 0o660)
    const hash = createHash('sha256')
    let sizeBytes = 0
    let head = Buffer.alloc(0)
    try {
      for await (const chunk of body) {
        sizeBytes += chunk.length
        if (sizeBytes > maxBytes) throw new TooLargeError()
        if (head.length < 16) head = Buffer.concat([head, chunk]).subarray(0, 16)
        hash.update(chunk)
        await file.writeFile(chunk)
      }
      // 「保存済み」と記録した後に、電源断などで中身が失われないようにする
      await file.sync()
      await file.close()
      await rename(temporary, path)
    } catch (err) {
      await file.close().catch(() => {})
      await rm(temporary, { force: true }).catch(() => {})
      throw err
    }
    return { sizeBytes, sha256: hash.digest('hex'), head }
  }

  async open(key: string): Promise<ReadableStream<Uint8Array> | undefined> {
    const path = this.path(key)
    if (!(await stat(path).catch(() => undefined))?.isFile()) return undefined
    return Readable.toWeb(createReadStream(path)) as ReadableStream<Uint8Array>
  }

  async remove(key: string): Promise<void> {
    await rm(this.path(key), { force: true })
  }

  async removeUnfinished(olderThanMs: number): Promise<number> {
    let count = 0
    for await (const [dir, name] of this.entries()) {
      if (!name.endsWith('.part')) continue
      const path = join(this.root, dir, name)
      const info = await stat(path).catch(() => undefined)
      if (!info || Date.now() - info.mtimeMs < olderThanMs) continue
      await rm(path, { force: true })
      count++
    }
    return count
  }

  async *files(): AsyncIterable<{ key: string; modifiedAt: Date; sizeBytes: number }> {
    for await (const [dir, name] of this.entries()) {
      const info = ID.test(name) ? await stat(join(this.root, dir, name)).catch(absent) : undefined
      if (info?.isFile()) yield { key: `${dir}/${name}`, modifiedAt: info.mtime, sizeBytes: info.size }
    }
  }

  async exists(key: string): Promise<boolean> {
    return !!(await stat(this.path(key)).catch(absent))?.isFile()
  }

  async check(): Promise<void> {
    await readdir(this.root)
  }

  /** このシステムが作ったディレクトリだけを見る。保存先に別のものがあっても触らない */
  private async *entries(): AsyncIterable<[dir: string, name: string]> {
    for (const dir of (await readdir(this.root).catch(absent)) ?? []) {
      if (ID.test(dir)) for (const name of (await readdir(join(this.root, dir)).catch(absent)) ?? []) yield [dir, name]
    }
  }
}
