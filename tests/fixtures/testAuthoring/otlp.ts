/*
 * Copyright OpenSearch Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

/** Span[] → an OTLP/JSON ExportTraceServiceRequest for the server's `POST /v1/traces` receiver (file trace store). */

import type { Span } from '../../../types';

function anyValue(v: unknown): Record<string, unknown> {
  if (typeof v === 'boolean') return { boolValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v };
  return { stringValue: typeof v === 'string' ? v : JSON.stringify(v) };
}

const attrs = (o: Record<string, unknown> | undefined) => Object.entries(o ?? {}).map(([key, value]) => ({ key, value: anyValue(value) }));
const nanos = (iso: string) => (BigInt(Date.parse(iso)) * 1_000_000n).toString();

export function spansToOtlp(spans: Span[]): object {
  const service = String(spans[0]?.attributes?.['service.name'] ?? 'demo-agent');
  return {
    resourceSpans: [{
      resource: { attributes: [{ key: 'service.name', value: { stringValue: service } }] },
      scopeSpans: [{
        scope: { name: 'demo' },
        spans: spans.map((s) => ({
          traceId: s.traceId,
          spanId: s.spanId,
          ...(s.parentSpanId ? { parentSpanId: s.parentSpanId } : {}),
          name: s.name,
          kind: 1,
          startTimeUnixNano: nanos(s.startTime),
          endTimeUnixNano: nanos(s.endTime),
          attributes: attrs(Object.fromEntries(Object.entries(s.attributes ?? {}).filter(([k]) => k !== 'service.name'))),
          events: (s.events ?? []).map((e: any) => ({ name: e.name, timeUnixNano: nanos(e.time ?? s.endTime), attributes: attrs(e.attributes) })),
          status: { code: s.status === 'ERROR' ? 2 : s.status === 'OK' ? 1 : 0 },
        })),
      }],
    }],
  };
}
