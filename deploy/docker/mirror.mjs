// 証跡の控えを取る・戻す。pws.sh から使う
//   mirror.mjs save <証跡> <控え> <消えた証跡を残す日数>   mirror.mjs restore <控え> <証跡>
// 証跡のファイルは、作った後に変わらない。名前と大きさが同じなら同じものとみなし、ないものだけを複写する
import { chown, copyFile, mkdir, open, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const [command, from, to, days] = process.argv.slice(2)
const ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const absent = (err) => { if (err.code !== 'ENOENT') throw err }
async function list(root) {
  const files = new Map()
  for (const dir of (await readdir(root)).filter((d) => ID.test(d))) {
    for (const name of (await readdir(join(root, dir))).filter((n) => ID.test(n))) {
      // 調べている間に、保持期間で消えることがある
      const info = await stat(join(root, dir, name)).catch(absent)
      if (info?.isFile()) files.set(`${dir}/${name}`, info)
    }
  }
  return files
}
const [source, existing, owner] = [await list(from), await list(to), await stat(to)]
/** 途中で止まっても、欠けたファイルを正しい名前で残さない。日時は、復元の後の照合で「作ったばかり」と扱われないよう引き継ぐ */
async function copy(key) {
  const [target, dir, info] = [join(to, key), dirname(join(to, key)), source.get(key)]
  if (await mkdir(dir, { recursive: true, mode: 0o2770 })) await chown(dir, owner.uid, owner.gid)
  const part = `${target}.0.part`
  if (await copyFile(join(from, key), part).then(() => false, (err) => { absent(err); return true })) return
  await utimes(part, info.atime, info.mtime)
  const file = await open(part, 'r')
  await file.sync()
  await file.close()
  await chown(part, owner.uid, owner.gid)
  await rename(part, target)
  copied++
}
let copied = 0
const missing = [...source].filter(([key, info]) => existing.get(key)?.size !== info.size).map(([key]) => key)
await Promise.all(Array.from({ length: 8 }, async () => { for (let key; (key = missing.pop()); ) await copy(key) }))
console.log(`証跡: ${source.size} 個のうち、新しい ${copied} 個を複写しました`)

if (command === 'save') {
  // 元から消えたものは、DBのバックアップを残す間は控えに残す。その間のどの時点へも戻せるようにするため
  const ledger = join(to, 'removed.json')
  const since = JSON.parse((await readFile(ledger, 'utf8').catch(absent)) ?? '{}')
  const [gone, now] = [{}, Date.now()]
  let removed = 0
  for (const key of existing.keys()) {
    if (source.has(key)) continue
    const at = since[key] ?? now
    if (now - at <= (Number(days) + 1) * 86_400_000) { gone[key] = at; continue }
    await rm(join(to, key), { force: true })
    removed++
  }
  await writeFile(`${ledger}.part`, JSON.stringify(gone))
  await chown(`${ledger}.part`, owner.uid, owner.gid)
  await rename(`${ledger}.part`, ledger)
  if (removed > 0) console.log(`期限を過ぎた控えを ${removed} 個消しました`)
}
