import { describe, expect, it } from 'vitest';
import { extractOtp } from '../src/services/otp';

const noMatch = { otp: null, verifyLink: null, verifyLinks: [] };

describe('OTP and verification links', () => {
  it.each([
    ['no-reply@accounts.google.com', 'Google verification code', 'G-123456 is your Google verification code.', 'G-123456'],
    ['noreply@github.com', 'Your GitHub verification code', 'Your verification code is: 418291.', '418291'],
    ['noreply@tm.openai.com', 'Your ChatGPT code', 'Your login code is 526731.', '526731'],
    ['no-reply@claude.ai', 'Sign in to Claude', '827491', '827491'],
    ['account@jetbrains.com', 'JetBrains security code', 'Security code: EDU-94K2', 'EDU-94K2'],
    ['noreply@discord.com', 'Discord verification code', 'Your verification code: 932552', '932552'],
    ['mailer@school.ac.cn', '邮箱验证', '您的验证码为：１２３４５６，五分钟内有效。', '123456'],
    ['mailer@school.ac.tw', '登入通知', '654321 是您的驗證碼。', '654321'],
    ['no-reply@site.com', 'One-time code', '2026\n\n4928', '4928'],
    ['noreply@tm.openai.com', 'Your ChatGPT code is 731852', '', '731852'],
    ['noreply@github.com', 'GitHub launch code', '194383', '194383'],
  ])('extracts a code from %s', (from, subject, text, otp) => {
    expect(extractOtp({ from, subject, text })).toEqual({ otp, verifyLink: null, verifyLinks: [] });
  });

  it.each([
    { text: 'Copyright 2026. Invoice $182500. Postal code 12345.' },
    { text: 'Your security code is $8500. Your confirmation code is 1299.00.' },
    { text: '验证码：2026年；登录码：6000元' },
    { html: '<style>.otp{color:#123456}</style><!-- security code: 222333 --><p>zip: 98767</p>' },
    { text: 'Your OTP: #887766. One-time code: 123456789.' },
    { text: 'Print your shipping code or use https://shop.example.com/order?code=1221' },
    { text: 'Confirm: https://links.example.com/unsubscribe?token=12345' },
    { html: '<a href="javascript:alert(1)">Verify</a><a href="https://user@example.com/verify?token=1234">Confirm</a>' },
  ])('ignores unrelated content %#', message => expect(extractOtp(message)).toEqual(noMatch));

  it('extracts verification links from HTML and text', () => {
    expect(extractOtp({ from: 'noreply@discord.com', subject: 'Verify email', html: '<a href="https://discord.com/verify?token=aabb&amp;v=1234">Verify Email</a>' }).verifyLink)
      .toBe('https://discord.com/verify?token=aabb&v=1234');
    expect(extractOtp({ text: '请确认邮箱\nhttps://accounts.example.com/confirm?token=aabb).' }).verifyLink)
      .toBe('https://accounts.example.com/confirm?token=aabb');
  });

  it('uses the visible HTML when MIME text has no code', () => {
    expect(extractOtp({ html: '<p>Verification code:</p><b>71&#x37;744</b>' }).otp).toBe('717744');
  });

  it('preserves the first verified link and caps the list at three distinct URLs', () => {
    const base = 'https://accounts.example.com/';
    const verify = base + 'verify?token=first';
    const confirm = base + 'confirm?token=second';
    const activate = base + 'activate?token=third';
    const html = [verify, verify, base + 'unsubscribe?token=reject', confirm, activate, base + 'verify?token=fourth']
      .map(href => '<a href="' + href + '">Verify</a>').join('');
    expect(extractOtp({ html })).toEqual({ otp: null, verifyLink: verify, verifyLinks: [verify, confirm, activate] });
  });
});
