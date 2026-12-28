// スレッドのキー（`<chat_id>:<thread_ts>`）。threads.json のキーと、各モジュールのやり取りに使う。

export const threadKey = (chat_id: string, thread_ts: string) => `${chat_id}:${thread_ts}`

export function parseKey(key: string) {
  const i = key.indexOf(':')
  return { chat_id: key.slice(0, i), thread_ts: key.slice(i + 1) }
}
