import { describe, it, expect } from 'vitest'
import { mapStopReason } from '@/lib/models/anthropic'

describe('mapStopReason', () => {
  it('maps max_tokens to length', () => expect(mapStopReason('max_tokens')).toBe('length'))
  it('maps end_turn to stop', () => expect(mapStopReason('end_turn')).toBe('stop'))
})
