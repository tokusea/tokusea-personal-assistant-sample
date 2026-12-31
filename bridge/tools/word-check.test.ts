import { expect, test } from 'bun:test'
import { check } from './word-check.ts'

const names = (s: string) => check(s).map(h => h.name)

test('言い換えたい語を拾い、行の番号を返す', () => {
  expect(check('済みです\n鍵を登録し、表示を確かめました')).toMatchObject([
    { line: 2, name: '確かめ' },
    { line: 2, name: '鍵' },
  ])
  expect(names('写しを作り、控えは残します。前の版に戻せます')).toEqual(['版', '控え・写し', '控え・写し'])
})

test('コード・URL・引用と、別の意味の語は拾わない', () => {
  expect(names('`見本.md` と https://example.com/見本 と「確かめて」')).toEqual([])
  expect(names('```\n正本\n```')).toEqual([])
  expect(names('鍵になる一歩で、控えめに書き、SSH 鍵の本を出版した')).toEqual([])
})

test('100字を超える文だけを長い文にする', () => {
  expect(names('あ'.repeat(100))).toEqual([])
  expect(names('あ'.repeat(101))).toEqual(['長い文'])
  expect(names(`${'あ'.repeat(60)}。${'い'.repeat(60)}`)).toEqual([])
})
