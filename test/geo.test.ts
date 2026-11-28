import { describe, expect, it, vi } from 'vitest'
import { AmapGeocoder, formatPlace, wgs84ToGcj02 } from '../src/geo/amap.js'

const regeo = {
  status: '1',
  regeocode: {
    formatted_address: '上海市徐汇区龙华街道国际传媒港',
    addressComponent: { district: '徐汇区', township: '龙华街道', streetNumber: { street: '龙文路' } },
    aois: [{ name: '国际传媒港' }],
    pois: [{ name: '某咖啡店' }],
    roads: [{ name: '龙文路', distance: '12.06', direction: '南' }],
  },
}

describe('AMap reverse geocoding', () => {
  it('converts WGS-84 to GCJ-02 inside China and leaves other coordinates alone', () => {
    const gcj = wgs84ToGcj02(39.9087, 116.3975)
    expect(gcj.lat).toBeCloseTo(39.9101, 3)
    expect(gcj.lon).toBeCloseTo(116.4037, 3)
    expect(wgs84ToGcj02(37.77, -122.42)).toEqual({ lat: 37.77, lon: -122.42 })
  })

  it('formats district + landmark + road like other Tesla apps', () => {
    expect(formatPlace(regeo)).toEqual({ name: '徐汇区国际传媒港(龙文路南)', address: '上海市徐汇区龙华街道国际传媒港' })
    const far = { ...regeo, regeocode: { ...regeo.regeocode, roads: [{ name: '淞湾路', distance: '91.63', direction: '南' }] } }
    expect(formatPlace(far)?.name).toBe('徐汇区国际传媒港(淞湾路南90米)')
    expect(formatPlace({ status: '0' })).toBeUndefined()
    expect(formatPlace({ status: '1', regeocode: { formatted_address: '上海市宝山区', addressComponent: {} } }))
      .toEqual({ name: '上海市宝山区', address: '上海市宝山区' })
  })

  it('sends GCJ-02 coordinates, caches by ~10 m, and returns undefined on failure', async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify(regeo)))
    const geocoder = new AmapGeocoder('amap-key', 'wgs84', fetcher)

    expect(await geocoder.reverse(31.16200, 121.45890)).toMatchObject({ name: '徐汇区国际传媒港(龙文路南)' })
    expect(await geocoder.reverse(31.162001, 121.458901)).toMatchObject({ name: '徐汇区国际传媒港(龙文路南)' })
    expect(fetcher).toHaveBeenCalledTimes(1)
    const url = new URL(String((fetcher.mock.calls[0] as unknown[])[0]))
    const [lon, lat] = (url.searchParams.get('location') ?? '').split(',').map(Number)
    // 转换后会偏移几百米，不应等于原始 WGS-84 坐标。
    expect(lon).not.toBeCloseTo(121.4589, 3)
    expect(lat).not.toBeCloseTo(31.162, 3)

    const failing = new AmapGeocoder('amap-key', 'gcj02', vi.fn(async () => {
      throw new TypeError('fetch failed')
    }))
    expect(await failing.reverse(31.2, 121.4)).toBeUndefined()
    expect(await geocoder.reverse(undefined, 121.4)).toBeUndefined()
  })
})
