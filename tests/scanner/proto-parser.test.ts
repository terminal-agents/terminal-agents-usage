import { describe, it, expect } from 'vitest';
import {
  readVarint,
  parseField,
  parseMessage,
  getField,
  getFields,
  parseFieldMessage,
  parseFieldString,
  parseContextStats,
} from '../../src/scanner/proto-parser.js';

// ── readVarint ──────────────────────────────────────────────────────────

describe('readVarint', () => {
  it('decodes single-byte varint (value < 128)', () => {
    const buf = Buffer.from([0x01]); // 1
    const [value, nextOffset] = readVarint(buf, 0);
    expect(value).toBe(1);
    expect(nextOffset).toBe(1);
  });

  it('decodes two-byte varint', () => {
    // 300 = 0b100101100 → varint: 0xAC 0x02
    const buf = Buffer.from([0xac, 0x02]);
    const [value, nextOffset] = readVarint(buf, 0);
    expect(value).toBe(300);
    expect(nextOffset).toBe(2);
  });

  it('decodes multi-byte varint', () => {
    // 1,000,000 in varint encoding
    const buf = Buffer.from([0xc0, 0x84, 0x3d]);
    const [value] = readVarint(buf, 0);
    expect(value).toBe(1000000);
  });

  it('decodes max 32-bit value', () => {
    const buf = Buffer.from([0xff, 0xff, 0xff, 0xff, 0x0f]);
    const [value] = readVarint(buf, 0);
    expect(value).toBe(0xffffffff);
  });

  it('decodes zero', () => {
    const buf = Buffer.from([0x00]);
    const [value] = readVarint(buf, 0);
    expect(value).toBe(0);
  });

  it('starts from given offset', () => {
    const buf = Buffer.from([0xff, 0x01]); // first byte is garbage, second is varint 1
    const [value, nextOffset] = readVarint(buf, 1);
    expect(value).toBe(1);
    expect(nextOffset).toBe(2);
  });
});

// ── parseField ──────────────────────────────────────────────────────────

describe('parseField', () => {
  it('returns null when offset at end of buffer', () => {
    const buf = Buffer.from([]);
    expect(parseField(buf, 0)).toBeNull();
  });

  it('parses varint field (wire type 0)', () => {
    // field 1, wire type 0 → tag = (1 << 3) | 0 = 0x08, value = 42
    const buf = Buffer.from([0x08, 0x2a]);
    const result = parseField(buf, 0);
    expect(result).not.toBeNull();
    const [field, nextOffset] = result!;
    expect(field.fieldNumber).toBe(1);
    expect(field.wireType).toBe(0);
    expect(field.varint).toBe(42);
    expect(nextOffset).toBe(2);
  });

  it('parses length-delimited field (wire type 2)', () => {
    // field 2, wire type 2 → tag = (2 << 3) | 2 = 0x12, length = 5, bytes = "hello"
    const payload = Buffer.from('hello');
    const buf = Buffer.concat([Buffer.from([0x12, 0x05]), payload]);
    const result = parseField(buf, 0);
    expect(result).not.toBeNull();
    const [field, nextOffset] = result!;
    expect(field.fieldNumber).toBe(2);
    expect(field.wireType).toBe(2);
    expect(field.bytes).toBeDefined();
    expect(field.bytes!.toString('utf-8')).toBe('hello');
    expect(nextOffset).toBe(2 + 5);
  });

  it('parses empty length-delimited field', () => {
    const buf = Buffer.from([0x12, 0x00]);
    const result = parseField(buf, 0);
    expect(result).not.toBeNull();
    const [field] = result!;
    expect(field.fieldNumber).toBe(2);
    expect(field.wireType).toBe(2);
    expect(field.bytes).toBeDefined();
    expect(field.bytes!.length).toBe(0);
  });

  it('throws on unknown wire type', () => {
    // wire type 5 doesn't exist in proto spec
    const buf = Buffer.from([0x2d]); // field 5, wire type 5
    expect(() => parseField(buf, 0)).toThrow('Unsupported protobuf wire type');
  });
});

// ── parseMessage ────────────────────────────────────────────────────────

describe('parseMessage', () => {
  it('parses empty buffer to empty map', () => {
    const result = parseMessage(Buffer.from([]));
    expect(result.size).toBe(0);
  });

  it('parses message with multiple fields', () => {
    // field 1 (varint) = 100, field 2 (string) = "test"
    const strBytes = Buffer.from('test');
    const buf = Buffer.concat([
      Buffer.from([0x08, 0x64]), // field 1, varint 100
      Buffer.from([0x12, 0x04]), // field 2, length 4
      strBytes,
    ]);
    const result = parseMessage(buf);
    expect(result.size).toBe(2);
    expect(getField(result, 1)?.varint).toBe(100);
    expect(parseFieldString(getField(result, 2)!)).toBe('test');
  });

  it('groups repeated fields under same field number', () => {
    // two field-3 varints: 10 and 20
    const buf = Buffer.from([0x18, 0x0a, 0x18, 0x14]);
    const result = parseMessage(buf);
    const fields = getFields(result, 3);
    expect(fields.length).toBe(2);
    expect(fields[0].varint).toBe(10);
    expect(fields[1].varint).toBe(20);
  });
});

// ── getField / getFields ────────────────────────────────────────────────

describe('getField', () => {
  it('returns first field for a given number', () => {
    const msg = parseMessage(Buffer.from([0x08, 0x2a]));
    const field = getField(msg, 1);
    expect(field).toBeDefined();
    expect(field!.varint).toBe(42);
  });

  it('returns undefined for missing field', () => {
    const msg = parseMessage(Buffer.from([0x08, 0x2a]));
    expect(getField(msg, 99)).toBeUndefined();
  });

  it('returns undefined from empty message', () => {
    const msg = parseMessage(Buffer.from([]));
    expect(getField(msg, 1)).toBeUndefined();
  });
});

describe('getFields', () => {
  it('returns empty array for missing field', () => {
    const msg = parseMessage(Buffer.from([0x08, 0x2a]));
    expect(getFields(msg, 99)).toEqual([]);
  });

  it('returns all repeated fields', () => {
    const buf = Buffer.from([0x18, 0x0a, 0x18, 0x14, 0x18, 0x1e]);
    const msg = parseMessage(buf);
    const fields = getFields(msg, 3);
    expect(fields.length).toBe(3);
    expect(fields.map((f) => f.varint)).toEqual([10, 20, 30]);
  });
});

// ── parseFieldMessage ───────────────────────────────────────────────────

describe('parseFieldMessage', () => {
  it('returns null for field without bytes', () => {
    const field = { fieldNumber: 1, wireType: 0, varint: 42 };
    expect(parseFieldMessage(field)).toBeNull();
  });

  it('parses nested message from field bytes', () => {
    // Inner message: field 1 (varint) = 7
    const inner = Buffer.from([0x08, 0x07]);
    // Outer: field 4 (length-delimited) containing inner
    const outer = Buffer.concat([Buffer.from([0x22, inner.length]), inner]);
    const msg = parseMessage(outer);
    const field4 = getField(msg, 4);
    expect(field4).toBeDefined();

    const nested = parseFieldMessage(field4!);
    expect(nested).not.toBeNull();
    expect(getField(nested!, 1)?.varint).toBe(7);
  });
});

// ── parseFieldString ────────────────────────────────────────────────────

describe('parseFieldString', () => {
  it('returns null for field without bytes', () => {
    const field = { fieldNumber: 1, wireType: 0, varint: 99 };
    expect(parseFieldString(field)).toBeNull();
  });

  it('decodes UTF-8 string from field bytes', () => {
    const text = '你好世界';
    const textBytes = Buffer.from(text, 'utf-8');
    const buf = Buffer.concat([Buffer.from([0x0a, textBytes.length]), textBytes]);
    const msg = parseMessage(buf);
    const field = getField(msg, 1);
    expect(parseFieldString(field!)).toBe('你好世界');
  });
});

// ── parseContextStats ───────────────────────────────────────────────────

describe('parseContextStats', () => {
  it('returns null for empty buffer', () => {
    expect(parseContextStats(Buffer.from([]))).toBeNull();
  });

  it('returns null when required fields are missing', () => {
    // Only field 2 present, missing field 1 (total tokens) and field 3 (inner)
    const buf = Buffer.from([0x10, 0xc8, 0x01]); // field 2 = 200
    expect(parseContextStats(buf)).toBeNull();
  });

  it('parses minimal valid context stats', () => {
    // Build protobuf manually:
    // field 1 (varint) = 50000 (total tokens)
    // field 3 (length-delimited) = inner message:
    //   field 1 (varint) = 50000
    //   (empty categories)
    const inner = Buffer.from([0x08, 0xd0, 0x86, 0x03]); // field 1 = 50000
    const buf = Buffer.concat([
      Buffer.from([0x08, 0xd0, 0x86, 0x03]), // field 1 = 50000
      Buffer.from([0x1a, inner.length]), // field 3, length-delimited
      inner,
    ]);

    const stats = parseContextStats(buf);
    expect(stats).not.toBeNull();
    expect(stats!.contextTotalTokens).toBe(50000);
    expect(stats!.contextWindowLimit).toBe(0);
    expect(stats!.categories).toEqual([]);
  });

  it('parses context stats with window limit', () => {
    // field 1 = 30000, field 2 = 200000, field 3 (inner with field 1 = 30000)
    const inner = Buffer.from([0x08, 0xb0, 0xea, 0x01]); // field 1 = 30000
    const buf = Buffer.concat([
      Buffer.from([0x08, 0xb0, 0xea, 0x01]), // field 1 = 30000
      Buffer.from([0x10, 0xc0, 0x9a, 0x0c]), // field 2 = 200000
      Buffer.from([0x1a, inner.length]),
      inner,
    ]);

    const stats = parseContextStats(buf);
    expect(stats).not.toBeNull();
    expect(stats!.contextTotalTokens).toBe(30000);
    expect(stats!.contextWindowLimit).toBe(200000);
  });

  it('parses context stats with categories', () => {
    // Build categories:
    // category 1: key="system", displayName="System Prompt", tokens=5000, bytes=20000
    const cat1Inner = Buffer.concat([
      Buffer.from([0x0a, 0x06]), Buffer.from('system'), // field 1 = "system"
      Buffer.from([0x12, 0x0d]), Buffer.from('System Prompt'), // field 2 = "System Prompt"
      Buffer.from([0x18, 0x88, 0x27]), // field 3 = 5000
      Buffer.from([0x20, 0xa0, 0x9c, 0x01]), // field 4 = 20000
    ]);
    const cat1 = Buffer.concat([
      Buffer.from([0x1a, cat1Inner.length]),
      cat1Inner,
    ]);

    // category 2: key="history", displayName="Conversation", tokens=3000, bytes=15000
    const cat2Inner = Buffer.concat([
      Buffer.from([0x0a, 0x07]), Buffer.from('history'),
      Buffer.from([0x12, 0x0c]), Buffer.from('Conversation'),
      Buffer.from([0x18, 0xb8, 0x17]), // field 3 = 3000
      Buffer.from([0x20, 0x98, 0x75]), // field 4 = 15000
    ]);
    const cat2 = Buffer.concat([
      Buffer.from([0x1a, cat2Inner.length]),
      cat2Inner,
    ]);

    // Inner message
    const inner = Buffer.concat([
      Buffer.from([0x08, 0x90, 0x4e]), // field 1 = 10000
      cat1,
      cat2,
    ]);

    // Outer message
    const buf = Buffer.concat([
      Buffer.from([0x08, 0x90, 0x4e]), // field 1 = 10000
      Buffer.from([0x10, 0xa0, 0x8d, 0x06]), // field 2 = 100000
      Buffer.from([0x1a, inner.length]),
      inner,
    ]);

    const stats = parseContextStats(buf);
    expect(stats).not.toBeNull();
    expect(stats!.contextTotalTokens).toBe(10000);
    expect(stats!.contextWindowLimit).toBe(100000);
    expect(stats!.categories.length).toBe(2);
    expect(stats!.categories[0]).toEqual({
      key: 'system',
      displayName: 'System Prompt',
      tokens: 5000,
      bytes: 20000,
    });
    expect(stats!.categories[1]).toEqual({
      key: 'history',
      displayName: 'Conversation',
      tokens: 3000,
      bytes: 15000,
    });
  });

  it('skips categories with empty key', () => {
    // Category with empty key should be skipped
    const catInner = Buffer.concat([
      // field 1 missing → empty key
      Buffer.from([0x18, 0x0a]), // field 3 = 10
    ]);
    const cat = Buffer.concat([
      Buffer.from([0x1a, catInner.length]),
      catInner,
    ]);

    const inner = Buffer.concat([
      Buffer.from([0x08, 0x01]), // field 1 = 1
      cat,
    ]);

    const buf = Buffer.concat([
      Buffer.from([0x08, 0x01]),
      Buffer.from([0x1a, inner.length]),
      inner,
    ]);

    const stats = parseContextStats(buf);
    expect(stats).not.toBeNull();
    expect(stats!.categories.length).toBe(0);
  });
});
