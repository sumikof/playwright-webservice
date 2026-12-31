import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, open, rename, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'

export interface Stored { sizeBytes: number; sha256: string; /** 種類を見分けるための先頭 */ head: Buffer }
/** 証跡の保存先。将来オブジェクトストレージなどへ替えられるよう、ここだけに閉じる */
export interface ArtifactStore {
  /** 上限を超えたら TooLargeError。途中の失敗では何も残さない */
  put(key: string, body: ReadableStream<Uint8Array>, maxBytes: number): Promise<Stored>
  /** ないときは undefined */
  open(key: string): Promise<ReadableStream<Uint8Array> | undefined>
}
export class TooLargeError extends Error {}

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
}
