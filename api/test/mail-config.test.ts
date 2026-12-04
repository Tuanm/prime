// The mailbox limits: defaults, overrides, and what a bad value falls back to.
import { describe, expect, test } from "bun:test";
import { MAIL_LIMIT_DEFAULTS, mailLimits, type Env } from "../src/config";

const limits = (vars: Record<string, string>) => mailLimits(vars as unknown as Env);

describe("mailLimits", () => {
  test("defaults", () => {
    const l = limits({});
    expect(l).toEqual({
      sendEnabled: true,
      sendPerHour: 10,
      sendPerDay: 30,
      sendGlobalPerDay: 100,
      sendMaxRecipients: 5,
      sendMaxBodyBytes: 131072,
      maxMessageBytes: 5242880,
      maxBoxBytes: 67108864,
      maxBoxMessages: 1000,
      inPerHour: 120,
      retentionMs: 7 * 86_400_000,
      viewMaxText: 262144,
    });
  });
  test("a retention past 7 days is read as 7: the bucket's lifecycle must outlast every row", () => {
    expect(limits({ MAIL_RETENTION_DAYS: "30" }).retentionMs).toBe(7 * 86_400_000);
    expect(limits({ MAIL_RETENTION_DAYS: "7" }).retentionMs).toBe(7 * 86_400_000);
    expect(limits({ MAIL_RETENTION_DAYS: "3" }).retentionMs).toBe(3 * 86_400_000);
  });
  test("overrides", () => {
    const l = limits({ MAIL_SEND_PER_HOUR: "3", MAIL_MAX_BOX_MESSAGES: "5", MAIL_RETENTION_DAYS: "0.5" });
    expect(l.sendPerHour).toBe(3);
    expect(l.maxBoxMessages).toBe(5);
    expect(l.retentionMs).toBe(43_200_000);
  });
  test("0 turns a rate counter off", () => {
    const l = limits({ MAIL_SEND_PER_HOUR: "0", MAIL_SEND_PER_DAY: "0", MAIL_SEND_GLOBAL_PER_DAY: "0", MAIL_IN_PER_HOUR: "0" });
    expect([l.sendPerHour, l.sendPerDay, l.sendGlobalPerDay, l.inPerHour]).toEqual([0, 0, 0, 0]);
  });
  test("0 or nonsense in a size, count or the retention is the default, so nothing becomes unbounded", () => {
    const l = limits({ MAIL_MAX_BOX_BYTES: "0", MAIL_MAX_BOX_MESSAGES: "-4", MAIL_MAX_MESSAGE_BYTES: "lots", MAIL_RETENTION_DAYS: "0", MAIL_SEND_MAX_RECIPIENTS: "0" });
    expect(l.maxBoxBytes).toBe(MAIL_LIMIT_DEFAULTS.maxBoxBytes);
    expect(l.maxBoxMessages).toBe(MAIL_LIMIT_DEFAULTS.maxBoxMessages);
    expect(l.maxMessageBytes).toBe(MAIL_LIMIT_DEFAULTS.maxMessageBytes);
    expect(l.retentionMs).toBe(7 * 86_400_000);
    expect(l.sendMaxRecipients).toBe(5);
  });
  test("MAIL_SEND fails closed: only unset or on leaves sending on", () => {
    expect(limits({}).sendEnabled).toBe(true);
    expect(limits({ MAIL_SEND: "on" }).sendEnabled).toBe(true);
    expect(limits({ MAIL_SEND: " ON " }).sendEnabled).toBe(true);
    expect(limits({ MAIL_SEND: "off" }).sendEnabled).toBe(false);
    expect(limits({ MAIL_SEND: "0" }).sendEnabled).toBe(false);
    expect(limits({ MAIL_SEND: "yes" }).sendEnabled).toBe(false);
  });
});
