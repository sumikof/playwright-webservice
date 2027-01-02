import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

/**
 * AES-256-GCM。鍵はDBの外に置き、DBには鍵IDだけを残す。
 * 追加認証データに保存先の識別子を含め、暗号文を別の行へ付け替えると復号に失敗する。
 */
export class SecretBox {
  private readonly active: string
  constructor(private readonly keys: ReadonlyMap<string, Buffer>) {
    const [first] = keys.keys()
    if (first === undefined) throw new Error('暗号鍵がありません')
    this.active = first
  }

  /** "id:base64鍵" をコンマで並べる。先頭を暗号化に使い、残りは復号だけに使う */
  static parse(text: string): SecretBox {
    const keys = text.split(',').map((part) => {
      const [id = '', key = ''] = part.trim().split(':')
      const buf = Buffer.from(key, 'base64')
      if (!/^[\w-]+$/.test(id) || buf.length !== 32) throw new Error('暗号鍵は「鍵ID:32バイトのbase64」の形で指定してください')
      return [id, buf] as const
    })
    return new SecretBox(new Map(keys))
  }

  seal(plain: string, context: string): { ciphertext: string; keyId: string } {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.keys.get(this.active)!, iv).setAAD(Buffer.from(context))
    const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
    return { ciphertext: Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64'), keyId: this.active }
  }

  open(sealed: { ciphertext: string; keyId: string }, context: string): string {
    const key = this.keys.get(sealed.keyId)
    if (!key) throw new Error(`鍵 ${sealed.keyId} が設定されていません`)
    const raw = Buffer.from(sealed.ciphertext, 'base64')
    const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12)).setAAD(Buffer.from(context)).setAuthTag(raw.subarray(12, 28))
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')
  }
}
