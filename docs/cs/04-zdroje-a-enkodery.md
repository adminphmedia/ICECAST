---
title: Zdroje a enkodéry
summary: Připojení studia přes BUTT a další programy, ostatní druhy zdrojů
category: Vysílání
audience: admin
---
## Druhy zdrojů
| Druh | Kdy ho použít |
|---|---|
| Příjem ze studia | enkodér se připojí k serveru a posílá zvuk |
| Stažení z adresy | server si sám bere jiný stream podle URL |
| Seznam skladeb | nahrané soubory, vhodné jako nouzová hudba |
| Jiná stanice | převezme vysílání jiné stanice, třeba společné noční pásmo |

## Připojení enkodéru
Každý enkodér chce stejné údaje. Najdeš je u zdroje a stanice je vidí v menu **Připojení**.

| Údaj | Hodnota |
|---|---|
| Typ serveru | Icecast |
| Adresa | doména serveru |
| Port | 8000 |
| Mountpoint | podle zdroje |
| Uživatel | podle zdroje, běžně `source` |
| Heslo | to, které se zobrazilo při založení |

### BUTT (zdarma pro Windows, macOS a Linux)
1. Otevři **Settings** a na kartě *Main* u serveru klikni na **ADD**.
2. Jako *Type* vyber **Icecast**. Do *Address* napiš doménu, do *Port* 8000.
3. Vyplň *Password*, *Icecast mountpoint* a *Icecast user*.
4. Na kartě *Audio* vyber zvukovou kartu a kodek. Doporučujeme MP3 nebo AAC s 192 kb/s a víc. Server z něj vyrobí ostatní formáty.
5. V nastavení zapni automatické připojení po výpadku.
6. Klikni na tlačítko přehrávání. Zdroj se do několika sekund ukáže jako *Připojeno*.

Stejně nastavíš Mixxx, RadioBOSS, SAM Broadcaster, hardwarové enkodéry i FFmpeg:
```
ffmpeg -re -i vstup.wav -c:a libmp3lame -b:a 192k -content_type audio/mpeg -f mp3 icecast://source:HESLO@stream.example.org:8000/MOUNT
```

## Nové heslo
Ztracené heslo nejde zobrazit. Klikni na **Vygenerovat nové heslo** a změň ho i v enkodéru. Staré přestane platit hned po nasazení.

## Zabezpečení
Spojení na port 8000 není šifrované, takže heslo zdroje jde po síti čitelně. Když enkodér umí TLS, přidej v nastavení Icecastu port s TLS. Jinak posílej zvuk přes VPN.

## Test zdroje
U stažení z adresy klikni na **Test**. Server změří formát, datový tok, hlasitost a rychlost odpovědi a upozorní na problémy. Adresy ve vnitřní síti odmítne, aby se test nedal zneužít k jejímu prohledávání.
