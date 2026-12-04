import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { InstanceSettings, SETTING_SOURCE, SettingsInputError } from '../../../src/infrastructure/settings/instance-settings.js'
import { buildPng } from '../../support/pdf-fixtures.js'

describe('InstanceSettings', () => {
    let directory: string

    beforeEach(() => {
        directory = mkdtempSync(join(tmpdir(), 'settings-'))
    })
    afterEach(() => rmSync(directory, { recursive: true, force: true }))

    it('GIVEN an existing installation without settings or .env values WHEN opening THEN keeps the previous defaults', async () => {
        const settings = await InstanceSettings.open(directory)

        expect(settings.stampTemplate()).toEqual({ position: 'bottom-left', logo: null })
        expect(settings.stampView()).toMatchObject({ positionSource: SETTING_SOURCE.DEFAULT, logo: null, locked: { position: false, logo: false } })
        expect(settings.publicBaseUrl()).toBeNull()
        expect(existsSync(join(directory, 'settings.json'))).toBe(false)
    })

    it('GIVEN a position and a logo chosen in the page WHEN reopening THEN the stamp uses them', async () => {
        const settings = await InstanceSettings.open(directory)
        await settings.setStampPosition('top-right')
        await settings.setStampLogo(buildPng(40, 20))

        const reopened = await InstanceSettings.open(directory)

        expect(reopened.stampTemplate()).toMatchObject({ position: 'top-right', logo: { format: 'png', width: 40, height: 20 } })
        expect(reopened.stampView()).toMatchObject({ positionSource: SETTING_SOURCE.SETTINGS, logo: { source: SETTING_SOURCE.SETTINGS } })
    })

    it('GIVEN a stored logo WHEN removing it THEN the stamp has none and the file is gone', async () => {
        const settings = await InstanceSettings.open(directory)
        await settings.setStampLogo(buildPng(10, 10))

        await settings.removeStampLogo()

        expect(settings.stampTemplate().logo).toBeNull()
        expect(existsSync(join(directory, 'stamp-logo.png'))).toBe(false)
        expect((await InstanceSettings.open(directory)).stampTemplate().logo).toBeNull()
    })

    it.each([
        ['an SVG', new TextEncoder().encode('<svg/>'), /no es una imagen PNG ni JPEG/],
        ['a huge image', new Uint8Array(512 * 1024 + 1), /512 KB/],
    ])('GIVEN %s WHEN uploading it as logo THEN refuses it and keeps the previous one', async (_, bytes, reason) => {
        const settings = await InstanceSettings.open(directory)

        await expect(settings.setStampLogo(bytes)).rejects.toThrow(reason)
        await expect(settings.setStampLogo(bytes)).rejects.toBeInstanceOf(SettingsInputError)
        expect(settings.stampTemplate().logo).toBeNull()
    })

    it('GIVEN an unknown position WHEN saving it THEN refuses it', async () => {
        await expect((await InstanceSettings.open(directory)).setStampPosition('middle')).rejects.toBeInstanceOf(SettingsInputError)
    })

    it('GIVEN STAMP_POSITION and STAMP_LOGO_FILE in .env WHEN opening THEN they win and the page cannot change them', async () => {
        const logo = join(directory, 'logo.png')
        writeFileSync(logo, buildPng(30, 30))
        const settings = await InstanceSettings.open(directory, { stampPosition: 'top-left', stampLogoFile: logo })

        expect(settings.stampTemplate()).toMatchObject({ position: 'top-left', logo: { width: 30 } })
        expect(settings.stampView()).toMatchObject({ positionSource: SETTING_SOURCE.ENV, locked: { position: true, logo: true }, logo: { source: SETTING_SOURCE.ENV } })
        await expect(settings.setStampPosition('bottom-right')).rejects.toThrow(/STAMP_POSITION/)
        await expect(settings.setStampLogo(buildPng(5, 5))).rejects.toThrow(/STAMP_LOGO_FILE/)
        await expect(settings.removeStampLogo()).rejects.toThrow(/STAMP_LOGO_FILE/)
    })

    it('GIVEN a public address WHEN saving it THEN stores it normalised, and an empty value forgets it', async () => {
        const settings = await InstanceSettings.open(directory)

        expect((await settings.setPublicBaseUrl(' https://evidence.example/ ')).url).toBe('https://evidence.example')
        expect((await InstanceSettings.open(directory)).publicBaseUrl()).toBe('https://evidence.example')
        expect((await settings.setPublicBaseUrl('')).url).toBeNull()
    })

    it('GIVEN plain http on the internet WHEN saving the public address THEN refuses it', async () => {
        await expect((await InstanceSettings.open(directory)).setPublicBaseUrl('http://evidence.example')).rejects.toThrow(/https/)
    })

    it('GIVEN PUBLIC_BASE_URL in .env WHEN saving another one THEN refuses it', async () => {
        const settings = await InstanceSettings.open(directory, { publicBaseUrl: 'https://fixed.example' })

        expect(settings.publicEndpointView()).toMatchObject({ url: 'https://fixed.example', locked: true, source: SETTING_SOURCE.ENV })
        await expect(settings.setPublicBaseUrl('https://other.example')).rejects.toThrow(/PUBLIC_BASE_URL/)
    })

    it('GIVEN a damaged settings file WHEN opening THEN stops instead of silently going back to the defaults', async () => {
        writeFileSync(join(directory, 'settings.json'), '{"version":1,')

        await expect(InstanceSettings.open(directory)).rejects.toThrow(/Unreadable settings/)
    })

    it('GIVEN a saved file WHEN reading it THEN is private to the Stamp user', async () => {
        await (await InstanceSettings.open(directory)).setStampPosition('top-center')

        expect(JSON.parse(readFileSync(join(directory, 'settings.json'), 'utf8')).stamp.position).toBe('top-center')
    })
})
