/**
 * prompt の定期実行の列。1つずつ順番に動かすが、動いているジョブが Chrome のロック待ちに入ったら、終わるのを待たずに次へ進む
 * （ロックは最大2時間空かないことがあり、Chrome を使わないジョブまで止まるため）。待っていたジョブは、空いたら並んで続く。
 * 同じサイトを同時に触らないことは、ロック（core/chrome.ts）が守る。
 */

import { onChromeWait } from '../core/chrome.ts'

let chain: Promise<void> = Promise.resolve()

/** run は、セッションのキーが決まったら（send の前に）onKey を呼ぶ */
export function enqueue(name: string, run: (onKey: (key: string) => void) => Promise<void>) {
  chain = chain.then(
    () =>
      new Promise<void>(next => {
        let off = () => {}
        const onKey = (key: string) => {
          off = onChromeWait(key, () => {
            console.error(`[scheduler] ${name}: waiting for Chrome, starting the next job`)
            next()
          })
        }
        Promise.resolve()
          .then(() => run(onKey))
          .catch(e => console.error(`[scheduler] ${name} failed`, e))
          .finally(() => {
            off()
            next()
          })
      }),
  )
}
