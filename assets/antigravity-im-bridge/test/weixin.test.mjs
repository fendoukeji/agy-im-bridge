import assert from 'node:assert/strict';
import { createCipheriv, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Store } from '../src/store.mjs';
import {
  decryptMedia,
  downloadUrl,
  isStaleReply,
  ITEM,
  normalizeMessage,
  parseAesKey,
  parseIlinkJson,
  WeixinChannel,
  WeixinLogin,
  weixinText,
} from '../src/weixin.mjs';

test('parseIlinkJson 保留大整数 message_id 精度', () => {
  const raw = '{"ret":0,"msgs":[{"message_id":9007199254740993123,"svr_id":1234567890123456789}]}';
  const parsed = parseIlinkJson(raw);
  assert.equal(parsed.msgs[0].message_id, '9007199254740993123');
  assert.equal(parsed.msgs[0].svr_id, '1234567890123456789');
});

test('normalizeMessage 解析文字、语音转写、图片附件与引用', () => {
  const ev = normalizeMessage({
    message_id: '10001',
    from_user_id: 'u@im.wechat',
    create_time_ms: 1700000000000,
    message_type: 1,
    item_list: [
      { type: ITEM.TEXT, text_item: { text: '帮我查一下' }, ref_msg: { title: '前一条', message_item: { type: ITEM.TEXT, text_item: { text: '原始引用' } } } },
      { type: ITEM.VOICE, voice_item: { text: '语音内容' } },
      { type: ITEM.IMAGE, image_item: { aeskey: '00112233445566778899aabbccddeeff', media: { encrypt_query_param: 'abc' } } },
    ],
  }, 'bot@im.bot');
  assert.equal(ev.channel, 'weixin');
  assert.equal(ev.chatType, 'p2p');
  assert.match(ev.text, /帮我查一下/);
  assert.match(ev.text, /语音内容/);
  assert.equal(ev.meta.resources.length, 1);
  assert.match(ev.meta.quote.text, /原始引用/);
});

test('AES-128-ECB 密钥解析（hex / base64 16B / base64 32-hex）与解密', () => {
  const key = randomBytes(16);
  const hex = key.toString('hex');
  assert.deepEqual(parseAesKey({ aeskey: hex }), key);
  assert.deepEqual(parseAesKey({ media: { aes_key: key.toString('base64') } }), key);
  assert.deepEqual(parseAesKey({ media: { aes_key: Buffer.from(hex, 'ascii').toString('base64') } }), key);

  const cipher = createCipheriv('aes-128-ecb', key, null);
  const plain = Buffer.from('hello weixin media');
  const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
  assert.deepEqual(decryptMedia(enc, key), plain);
});

test('downloadUrl 校验微信白名单域名', () => {
  assert.equal(downloadUrl({ encrypt_query_param: 'p=1' }), 'https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=p%3D1');
  assert.equal(downloadUrl({ full_url: 'https://mmbiz.qpic.cn/a.jpg' }), 'https://mmbiz.qpic.cn/a.jpg');
  assert.throws(() => downloadUrl({ full_url: 'https://evil.example.com/a.jpg' }), /没有可用的下载地址/);
});

test('weixinText 清理图片标记和五六级标题', () => {
  assert.equal(weixinText('##### 标题\n![图](https://a.com/1.png)\n正文'), '标题\n图（https://a.com/1.png）\n正文');
});

test('WeixinChannel：过期 context_token 自动无令牌降级重试 & 断点续发分段', async () => {
  const store = new Store(':memory:');
  const calls = [];
  let failOnceWithStale = true;
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    if (url.endsWith('ilink/bot/sendmessage') && failOnceWithStale && body.msg.context_token) {
      failOnceWithStale = false;
      return new Response(JSON.stringify({ ret: -2, errmsg: 'prepare failed' }), { status: 200 });
    }
    return new Response(JSON.stringify({ ret: 0 }), { status: 200 });
  };
  const wx = new WeixinChannel({
    accountId: 'bot@im.bot',
    token: 'tok',
    kv: store,
    fetchImpl,
    sleep: async () => {},
  });
  store.setKv('weixin:ctx:bot@im.bot:u1', JSON.stringify({ token: 'stale-ctx', at: Date.now() }));
  await wx.reply('m1', '你好微信', 'u-1', { chatId: 'u1' });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body.msg.context_token, 'stale-ctx');
  assert.equal(calls[1].body.msg.context_token, undefined);
  assert.equal(isStaleReply({ ret: -2, errmsg: 'prepare failed' }), true);
  assert.equal(isStaleReply({ ret: -14 }), true);
  store.close();
});

test('WeixinLogin 扫码状态机（wait -> scaned -> confirmed）', async () => {
  const seq = [
    { status: 'wait' },
    { status: 'scaned' },
    { status: 'confirmed', ilink_bot_id: 'bot@im.bot', bot_token: 'secret_tok', baseurl: 'https://ilinkai.weixin.qq.com', ilink_user_id: 'user@im.wechat' },
  ];
  let idx = 0;
  const fetchImpl = async (url) => {
    if (url.includes('get_bot_qrcode')) {
      return new Response(JSON.stringify({ qrcode: 'qr1', qrcode_img_content: 'https://qr.example/1' }), { status: 200 });
    }
    return new Response(JSON.stringify(seq[idx++] || { status: 'wait' }), { status: 200 });
  };
  const login = new WeixinLogin({ fetchImpl, sleep: async () => {} });
  let scanned = false;
  const res = await login.run({
    onQr: async () => {},
    onScanned: () => { scanned = true; },
  });
  assert.equal(scanned, true);
  assert.equal(res.accountId, 'bot@im.bot');
  assert.equal(res.userId, 'user@im.wechat');
});

test('WeixinChannel 下载并解密媒体附件到受控目录', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-wx-media-'));
  const store = new Store(':memory:');
  try {
    const key = randomBytes(16);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const cipher = createCipheriv('aes-128-ecb', key, null);
    const encrypted = Buffer.concat([cipher.update(png), cipher.final()]);
    const fetchImpl = async () => new Response(encrypted, { status: 200, headers: { 'content-length': String(encrypted.length) } });
    const wx = new WeixinChannel({ accountId: 'b', token: 't', kv: store, mediaDir: tmp, fetchImpl, sleep: async () => {} });
    const file = await wx.download('m99', { kind: 'image', aeskey: key.toString('hex'), media: { encrypt_query_param: 'x' } }, 0);
    assert.ok(file.endsWith('.png'));
    assert.deepEqual(fs.readFileSync(file), png);
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
