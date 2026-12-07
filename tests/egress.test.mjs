/**
 * 出站校验断言：地址分类与协议限制。
 * 这是防 SSRF 的唯一一道闸，分类错了等于没闸。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { isPublicAddress, openSecure } from '../server/egress.ts'

test('IPv4：私网、回环、链路本地、保留段一律拒绝', () => {
  for (const ip of ['10.0.0.1', '172.16.5.4', '192.168.1.1', '127.0.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '240.0.0.1', '255.255.255.255']) {
    assert.equal(isPublicAddress(ip), false, `${ip} 应被拒绝`)
  }
})

test('IPv4：公网地址放行', () => {
  for (const ip of ['1.1.1.1', '8.8.8.8', '114.114.114.114', '223.5.5.5']) {
    assert.equal(isPublicAddress(ip), true, `${ip} 应放行`)
  }
})

test('IPv6：回环、唯一本地、链路本地、组播拒绝', () => {
  for (const ip of ['::1', '::', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'ff02::1']) {
    assert.equal(isPublicAddress(ip), false, `${ip} 应被拒绝`)
  }
})

test('IPv6：IPv4 映射按 v4 规则判', () => {
  assert.equal(isPublicAddress('::ffff:127.0.0.1'), false)
  assert.equal(isPublicAddress('::ffff:8.8.8.8'), true)
})

test('IPv6：公网地址放行', () => {
  assert.equal(isPublicAddress('2606:4700:4700::1111'), true)
})

test('拒绝 http://，且不发请求', async () => {
  await assert.rejects(() => openSecure('http://example.com'), /只允许 https/)
})

test('拒绝 IP 字面量的私网地址，且不发请求', async () => {
  await assert.rejects(() => openSecure('https://127.0.0.1:8443/x'), /非公网地址/)
})

test('拒绝非法 URL', async () => {
  await assert.rejects(() => openSecure('not-a-url'), /地址不合法/)
})
