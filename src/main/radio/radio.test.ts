import { afterEach, describe, expect, it, vi } from 'vitest'
import { archiveEpisodes, archiveItems, searchStations } from './radio'

const answer = (body: unknown) =>
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok: true, status: 200, json: async () => body }))
  )
afterEach(() => vi.unstubAllGlobals())

describe('radio sources', () => {
  it('keeps only stations with a playable http stream', async () => {
    answer([
      { stationuuid: 'a', name: ' Talk FM ', url_resolved: 'https://s.example/live', countrycode: 'GB' },
      { stationuuid: 'b', name: 'Bad', url_resolved: 'rtsp://x' }
    ])
    expect(await searchStations('talk')).toEqual([
      { id: 'a', name: 'Talk FM', url: 'https://s.example/live', country: 'GB', tags: undefined }
    ])
  })
  it('takes only public-domain archive items and their mp3 files', async () => {
    answer({
      response: {
        docs: [
          { identifier: 'otr1', title: 'Show', licenseurl: 'http://creativecommons.org/publicdomain/mark/1.0/' },
          { identifier: 'otr2', licenseurl: 'http://creativecommons.org/licenses/by/3.0/' }
        ]
      }
    })
    expect((await archiveItems()).map(i => i.id)).toEqual(['otr1'])
    answer({
      metadata: { licenseurl: 'http://creativecommons.org/publicdomain/zero/1.0/' },
      files: [
        { name: 'ep_01.mp3', format: 'VBR MP3' },
        { name: 'ep_01.ogg', format: 'Ogg Vorbis' }
      ]
    })
    expect(await archiveEpisodes('otr1')).toEqual([
      { key: 'otr1/ep_01.mp3', name: 'ep 01', url: 'https://archive.org/download/otr1/ep_01.mp3' }
    ])
    answer({ metadata: {}, files: [{ name: 'a.mp3', format: 'VBR MP3' }] })
    expect(await archiveEpisodes('otr3')).toEqual([])
  })
})
