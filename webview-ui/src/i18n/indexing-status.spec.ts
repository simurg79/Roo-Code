import i18next, { loadTranslations } from "./setup"

beforeAll(() => loadTranslations())

describe("T55 localized code-index failure count", () => {
	it.each([
		["ru", 1],
		["ru", 2],
		["ru", 5],
		["ru", 21],
		["pl", 1],
		["pl", 2],
		["pl", 5],
		["pl", 22],
	])("uses the requested language and shows the full count for %s / %i", (language, count) => {
		const details = i18next.t("chat:indexingStatus.filesFailed", { lng: language, count, returnDetails: true })
		expect({ language: details.usedLng, count: details.res.match(/\d+/)?.[0] }).toEqual({
			language,
			count: String(count),
		})
	})
})
