# Family Photo Scanner

Windowsos Electron alkalmazás családi fényképek és dokumentumok egyszerű digitalizálásához. WIA-szkennerről olvas be, egy teljes lapon több fotót is felismer, majd külön képfájlokba vágja őket. A feldolgozás helyben, a saját gépen történik.

> A projekt fejlesztés alatt áll. Az automatikus kivágás eredményét mindig ellenőrizd, az eredeti scaneket pedig őrizd meg.

## Fő funkciók

- WIA-kompatibilis szkennerek kezelése Windowson
- valós idejű beolvasási előnézet támogatott drivereknél
- több papírkép felismerése és kivágása egy teljes scanből
- papírkép- és negatívfeldolgozási mód
- szkenner- és felbontásspecifikus üresháttér-referencia
- interaktív háttér-finomhangolás és újravágás
- több dokumentumoldal beolvasása és PDF-be mentése
- helyi szegélyvágó, ferdeségkorrekciós és tájolási segédeszközök
- mobilról is megnyitható, helyi képellenőrző felület

## Adatvédelem és helyi működés

A Family Photo Scanner a képek feldolgozását a felhasználó saját számítógépén végzi. Az alkalmazás beépített funkciói nem továbbítják a beolvasott fotókat felhőszolgáltatásba vagy más külső szolgáltatóhoz.

Az opcionális képellenőrző felület külön indítható, és kizárólag a helyi hálózaton teszi elérhetővé a kiválasztott képeket. Mivel nem biztosít felhasználói hitelesítést vagy titkosított kapcsolatot, használata megbízható magánhálózaton ajánlott. A felület a hozzá tartozó folyamat leállításával megszünteti a hálózati elérést.

## Követelmények

- Windows 10 vagy Windows 11
- Node.js 22.12 vagy újabb
- npm
- WIA-kompatibilis szkenner és telepített gyártói driver
- Windows PowerShell és a .NET Framework C# fordítója a valós idejű előnézeti segédhez

## Telepítés és indítás

```powershell
npm ci
npm start
```

Az alapértelmezett kimeneti könyvtár a felhasználó `Pictures\FamilyPhotoScans` mappája, de az alkalmazásban másik hely választható.

## Használat

### Fotók beolvasása

1. Válaszd ki a szkennert és a kívánt felbontást.
2. Add meg, hogy papírképet vagy negatívot olvasol be.
3. Válaszd ki a mentési mappát.
4. Nyomd meg a „Beolvasás és kivágás” gombot.
5. Ellenőrizd a teljes scant, a zöld háttérmaszkot és a kivágott fotókat.

Első használatkor érdemes üresháttér-referenciát készíteni:

1. Hagyd üresen a szkennerüveget, és csukd le a fedelet.
2. Válaszd ki a szkennert és a felbontást.
3. Nyisd le a „Háttérfelismerés és újravágás” részt.
4. Kattints az „Üres szkenner rögzítése” gombra.

A referencia az adott szkennerhez és felbontáshoz tartozik. Ha nincs megfelelő referencia, a program automatikus háttérbecslést használ.

### Dokumentum PDF

1. Válaszd a „Dokumentum PDF” fület.
2. Állítsd be a szkennert, a felbontást, a dokumentum nevét és a mentési mappát.
3. Olvasd be sorban a teljes oldalakat, vagy használd a körbevágott beolvasást.
4. Ellenőrizd az oldallistát.
5. Kattints a „PDF mentése” gombra, és válaszd ki a végleges fájlnevet.

## Windows installer készítése

```powershell
npm run build
```

A build a `dist` könyvtárba kerül, amely nincs verziókezelés alatt. A létrejövő installer nincs saját tanúsítvánnyal kódaláírva; nyilvános bináris release előtt állíts be Windows code-signing folyamatot és egyedi alkalmazásikont.

## Helyi utófeldolgozó parancsok

Fehér vagy krémszínű szegély vágása és kisebb ferdeség javítása:

```powershell
npm run finalize -- "D:\Scans\cropped" "D:\Scans\final" --no-autorotate --overwrite
```

Helyi tájolási batch:

```powershell
npm run orient -- "D:\Scans\cropped"
```

Helyi képellenőrző felület:

```powershell
npm run review -- "D:\Scans\final" 4589
```

Saját gépen a `http://127.0.0.1:4589/` cím nyitható meg. Ugyanazon a megbízható hálózaton telefonról a számítógép LAN IP-címével érhető el.

## Projektstruktúra

```text
src/                       Electron alkalmazás és helyi feldolgozók
src/native/                WIA valós idejű előnézeti C# segéd
assets/models/             face-api Tiny Face Detector súlyok
scripts/check-project.js   forrásfájl-ellenőrzés
.github/workflows/         automatikus repository-ellenőrzések
```

## Ellenőrzések

```powershell
npm run check
npm audit --omit=dev
```

Az automatikus ellenőrzés a JavaScript- és JSON-fájlokat vizsgálja. A fizikai szkenner működését manuálisan kell tesztelni. Az audit parancs a release-be kerülő futásidejű függőségeket ellenőrzi; a dev-only buildeszközök tranzitív találatait külön kell értékelni.

## Korlátok

- A WIA-integráció Windows-specifikus.
- A valós idejű előnézet a szkenner driverének képességeitől függ.
- Világos szélű, sérült vagy egymást fedő fotóknál kézi korrekció szükséges lehet.
- Az automatikus tájolás és kivágás tévedhet.
- A projekt jelenleg nem tartalmaz aláírt bináris release-t és hardveres integrációs tesztet.

## Közreműködés és biztonság

Lásd a [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md) és [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) fájlokat.

## Licenc

A projekt az [Apache License 2.0](LICENSE) feltételei szerint használható, módosítható és terjeszthető. A szerzői jogi és harmadik félre vonatkozó megjegyzéseket a [NOTICE](NOTICE) és [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) fájlok tartalmazzák.
