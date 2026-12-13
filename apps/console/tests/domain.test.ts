import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toCents, toInteger } from '../lib/domain.ts';

test('Türkçe fiyat girişi kuruşa hassas olarak dönüşür', () => {
  assert.equal(toCents('19,99'), 1999);
  assert.equal(toCents('0.01'), 1);
  assert.equal(toCents('1234.5'), 123450);
});
test('Yuvarlama veya bilimsel gösterimle fiyat değiştirilmez', () => {
  for (const value of ['1.999', '-10', '0', '1e3', '1.234,50', 'Infinity', '']) assert.throws(() => toCents(value));
});
test('Adet tam sayı ve güvenli aralıkta olmalı', () => {
  assert.equal(toInteger('0002'), 2);
  assert.equal(toInteger('-2', true), -2);
  assert.equal(toInteger('+5', true), 5);
  for (const value of ['1.5', '-1', '1e2', '9007199254740992']) assert.throws(() => toInteger(value));
});
