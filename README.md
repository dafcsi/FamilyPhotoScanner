# Family Photo Scanner

[![Checks](https://github.com/dafcsi/FamilyPhotoScanner/actions/workflows/checks.yml/badge.svg)](https://github.com/dafcsi/FamilyPhotoScanner/actions/workflows/checks.yml)

Nyílt forráskódú Windows-alkalmazás családi fényképek és dokumentumok digitalizálásához. A Family Photo Scanner WIA-kompatibilis szkennerről olvas be, egyetlen szkennerüvegen több fotót is felismer és külön képfájlokba vág, valamint többoldalas PDF-dokumentumok készítését is támogatja.

A teljes feldolgozás helyben, a felhasználó saját számítógépén történik.

## Fő funkciók

- WIA-kompatibilis szkennerek kezelése Windows 10 és Windows 11 rendszeren
- több papírkép automatikus felismerése és kivágása egyetlen beolvasásból
- papírkép- és negatívfeldolgozási mód
- valós idejű beolvasási előnézet támogatott szkennerillesztőknél
- szkenner- és felbontásspecifikus üresháttér-referencia
- interaktív háttér-finomhangolás és újravágás
- többoldalas dokumentumok összeállítása és mentése PDF-formátumban
- helyi szegélyvágó, ferdeségkorrekciós és tájolási eszközök
- asztali gépről és mobilról is használható helyi képellenőrző felület

> [!IMPORTANT]
> Az automatikus felismerés és kivágás nem tévedhetetlen. A kész képeket mindig ellenőrizd, az eredeti beolvasásokat pedig őrizd meg.

## Rendszerkövetelmények

- Windows 10 vagy Windows 11
- WIA-kompatibilis szkenner és a gyártó telepített illesztőprogramja
- Node.js 22.12 vagy újabb, valamint npm a forrásból történő futtatáshoz

A valós idejű előnézethez Windows PowerShell és a .NET Framework C#-fordítója is szükséges. Ha a szkenner illesztőprogramja nem támogatja az előnézeti módot, az elérhető funkciók köre eltérhet.

## Gyors kezdés

Klónozd a repositoryt, telepítsd a függőségeket, majd indítsd el az alkalmazást:

```powershell
git clone https://github.com/dafcsi/FamilyPhotoScanner.git
cd FamilyPhotoScanner
npm ci
npm start
```

Az alapértelmezett mentési hely a felhasználó `Pictures\FamilyPhotoScans` mappája. Az alkalmazásban bármikor másik célmappa választható.

## Használat

### Fényképek beolvasása

1. Válaszd ki a szkennert és a kívánt felbontást.
2. Állítsd be a forrás típusát: papírkép vagy negatív.
3. Válaszd ki a mentési mappát, és adj meg egy fájlnév-előtagot.
4. Indítsd el a beolvasást és az automatikus kivágást.
5. Ellenőrizd az eredeti beolvasást, a felismerési maszkot és a kivágott képeket.

### Háttérreferencia készítése

Az üresháttér-referencia pontosabb felismerést biztosíthat, különösen világos szélű vagy alacsony kontrasztú fényképeknél.

1. Hagyd üresen a szkennerüveget, és csukd le a fedelet.
2. Válaszd ki a használni kívánt szkennert és felbontást.
3. Nyisd meg a **Háttérfelismerés és újravágás** részt.
4. Válaszd az **Üres szkenner rögzítése** műveletet.

A referencia az adott szkennerhez és felbontáshoz tartozik. Ha nem áll rendelkezésre megfelelő referencia, az alkalmazás automatikus háttérbecslést használ.

### Dokumentum mentése PDF-ként

1. Nyisd meg a **Dokumentum PDF** fület.
2. Válaszd ki a szkennert, a felbontást, a dokumentum nevét és a mentési mappát.
3. Olvasd be egymás után az oldalakat.
4. Ellenőrizd az oldalak sorrendjét az oldallistában.
5. Válaszd a **PDF mentése** műveletet, majd add meg a végleges fájlnevet.

## Helyi utófeldolgozó eszközök

A repository néhány, parancssorból indítható kiegészítő eszközt is tartalmaz nagyobb képgyűjtemények feldolgozásához.

Fehér vagy krémszínű képszegély eltávolítása és kisebb ferdeség korrigálása:

```powershell
npm run finalize -- "D:\Scans\cropped" "D:\Scans\final" --no-autorotate --overwrite
```

Képek helyi, kötegelt tájolása:

```powershell
npm run orient -- "D:\Scans\cropped"
```

Képellenőrző felület indítása a 4589-es porton:

```powershell
npm run review -- "D:\Scans\final" 4589
```

A felület a saját gépen a `http://127.0.0.1:4589/` címen érhető el. Ugyanazon a helyi hálózaton mobilról a számítógép LAN IP-címével nyitható meg. A szolgáltatás a terminálban a `Ctrl+C` billentyűkombinációval állítható le.

> [!CAUTION]
> A képellenőrző felület nem használ felhasználói hitelesítést vagy TLS-t. Kizárólag megbízható magánhálózaton indítsd el, és használat után állítsd le.

## Adatvédelem

A Family Photo Scanner beépített funkciói nem továbbítják a beolvasott képeket felhőszolgáltatásba vagy más külső szolgáltatóhoz. A fényképek, háttérreferenciák, előnézetek és feldolgozott fájlok a kiválasztott helyi mappákban maradnak.

A projekt adatkezelést vagy hálózati működést érintő módosításainak egyértelműen dokumentálniuk kell az esetleges adatvédelmi hatásokat.

## Fejlesztés

| Parancs | Leírás |
| --- | --- |
| `npm start` | Az Electron-alkalmazás indítása fejlesztői környezetben |
| `npm run check` | JavaScript-, HTML-, JSON- és projektmetaadat-ellenőrzések futtatása |
| `npm test` | A repository automatikus ellenőrzéseinek futtatása |
| `npm audit --omit=dev` | A futásidejű függőségek ismert sérülékenységeinek ellenőrzése |
| `npm run build` | 64 bites Windows NSIS-telepítő készítése |

A fizikai szkenner működése automatizált környezetben nem tesztelhető, ezért a WIA-integrációt érintő módosításokhoz manuális hardverteszt is szükséges.

### Windows-telepítő készítése

```powershell
npm ci
npm run check
npm run build
```

Az elkészült fájlok a `dist` könyvtárba kerülnek. A jelenlegi buildfolyamat nem írja alá digitálisan a telepítőt; hivatalos bináris kiadás előtt Windows kódaláíró tanúsítvány és egyedi alkalmazásikon beállítása szükséges.

## Projektstruktúra

```text
src/                       Electron-alkalmazás és helyi képfeldolgozók
src/native/                WIA élő előnézetet biztosító C#-segéd
assets/models/             A helyi tájolást segítő modellfájlok
scripts/check-project.js   Repository- és forráskód-ellenőrzések
.github/workflows/         GitHub Actions munkafolyamatok
```

## Ismert korlátok

- A szkennerintegráció WIA-alapú, ezért az alkalmazás Windows-specifikus.
- Az elérhető felbontások és az előnézet működése a szkenner illesztőprogramjától függ.
- Világos szélű, sérült, erősen ferde vagy egymást fedő fényképeknél kézi korrekcióra lehet szükség.
- Az automatikus tájolás és kivágás eredményét minden esetben érdemes ellenőrizni.
- A repository jelenleg nem tartalmaz aláírt bináris kiadást vagy fizikai szkennerrel futó integrációs tesztet.

## Közreműködés

Hibajegyek és célzott pull requestek szívesen látottak. Beküldés előtt olvasd el a [közreműködési útmutatót](CONTRIBUTING.md), és futtasd az `npm run check` parancsot.

Biztonsági hibát ne nyilvános issue-ban jelents; kövesd a [biztonsági szabályzat](SECURITY.md) útmutatását.

## Licenc

A Family Photo Scanner az [Apache License 2.0](LICENSE) feltételei szerint használható, módosítható és terjeszthető. A szerzői jogi és harmadik féltől származó összetevőkre vonatkozó információkat a [NOTICE](NOTICE) és a [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) tartalmazza.
