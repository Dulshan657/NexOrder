import { describe, it, expect } from 'vitest'
import {
  homeBinChoices,
  homeChoiceRefusal,
  type HomeBinCandidateFacts,
} from '../supabase/functions/_shared/wie/homeBinHealth'

// NX-0059: a location already home to products of this product's own brand may
// be chosen as its home too — the NX-0049 sharing rule (locationMix sameBrand),
// applied to "Give it a home". A blank brand never matches.

const candidate = (o: Partial<HomeBinCandidateFacts> = {}): HomeBinCandidateFacts =>
  ({
    productId: 1,
    sku: 'TST-SHARE-100',
    binId: 20,
    binCode: 'TST-SHARE-L1',
    warehouseId: 7,
    binWarehouseId: 7,
    isActive: true,
    isHold: false,
    levelRole: 'pick',
    isPickZone: true,
    levelHuTypes: ['carton'],
    allowedLevelRoles: [],
    inActiveLayout: true,
    hasDockRoute: true,
    zoneAllowedCategories: null,
    category: 'Dry',
    capacitySlots: 10,
    usedSlots: 2,
    pendingSlots: 0,
    sizeFactor: 1,
    maxQty: null,
    onHandAtHome: 2,
    pendingQty: 0,
    slottingRefusal: null,
    binName: null,
    brand: 'Brand A',
    otherHomeSkus: ['TST-SHARE-900'],
    otherHomeBrands: ['Brand A'],
    ...o,
  }) as HomeBinCandidateFacts

describe('homeChoiceRefusal', () => {
  it("allows another product's home when all products homed there share this product's brand", () => {
    expect(homeChoiceRefusal(candidate())).toBeNull()
    // Case and surrounding spaces do not matter, as at putaway.
    expect(homeChoiceRefusal(candidate({ brand: ' brand a ', otherHomeBrands: ['BRAND A'] }))).toBeNull()
    expect(homeChoiceRefusal(candidate({
      otherHomeSkus: ['TST-SHARE-900', 'TST-SHARE-901'],
      otherHomeBrands: ['Brand A', 'brand a'],
    }))).toBeNull()
  })

  it('refuses, naming the first other SKU, when a product homed there has another brand', () => {
    expect(homeChoiceRefusal(candidate({ otherHomeBrands: ['Brand B'] })))
      .toBe('TST-SHARE-L1 is the home location of TST-SHARE-900; choose another location.')
  })

  it('refuses when the brands are mixed: one other brand is enough', () => {
    expect(homeChoiceRefusal(candidate({
      otherHomeSkus: ['TST-SHARE-900', 'TST-SHARE-901'],
      otherHomeBrands: ['Brand A', 'Brand B'],
    }))).toBe('TST-SHARE-L1 is the home location of TST-SHARE-900; choose another location.')
  })

  it('refuses when either brand is blank: a blank brand never matches', () => {
    expect(homeChoiceRefusal(candidate({ brand: null, otherHomeBrands: [null] })))
      .toBe('TST-SHARE-L1 is the home location of TST-SHARE-900; choose another location.')
    expect(homeChoiceRefusal(candidate({ brand: '  ', otherHomeBrands: ['  '] })))
      .toBe('TST-SHARE-L1 is the home location of TST-SHARE-900; choose another location.')
    expect(homeChoiceRefusal(candidate({ otherHomeBrands: [null] })))
      .toBe('TST-SHARE-L1 is the home location of TST-SHARE-900; choose another location.')
  })

  it('refuses when the brands of the other homes are not known (fails closed)', () => {
    expect(homeChoiceRefusal(candidate({ otherHomeBrands: [] })))
      .toBe('TST-SHARE-L1 is the home location of TST-SHARE-900; choose another location.')
  })

  it('a shared same-brand home is still refused for any other problem', () => {
    expect(homeChoiceRefusal(candidate({ isActive: false })))
      .toBe('Location TST-SHARE-L1 is inactive, so putaway never offers it.')
  })

  it('homeBinChoices lists a same-brand shared home and leaves out another brand\'s', () => {
    const choices = homeBinChoices([
      candidate({ binId: 21, binCode: 'TST-SHARE-L1' }),
      candidate({ binId: 22, binCode: 'TST-SHARE-L2', otherHomeBrands: ['Brand B'] }),
    ])
    expect(choices.map((c) => c.binCode)).toEqual(['TST-SHARE-L1'])
  })
})
