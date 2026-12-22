# Aplikasi iPhone / iPad (TestFlight dan Unlisted App)

Selain versi web ([IPHONE.md](IPHONE.md)), ada aplikasi iPhone asli yang dipasang dari link: tanpa langkah
Safari. Kode tampilannya sama (`web-app/src`), dibungkus dengan Capacitor (`web-app/ios`). Build dan unggah
berjalan di Mac milik GitHub, jadi **tidak perlu punya Mac**. Butuh iOS/iPadOS 16 atau lebih baru.

Perbedaan dengan versi lain: menu admin tidak ada (Apple melarang fitur tersembunyi). Kelola konten tetap
dari Android atau web; hasil **Publikasikan** otomatis masuk juga ke aplikasi iPhone.

## Biaya

Tidak ada biaya khusus untuk TestFlight atau Unlisted App, tetapi keduanya butuh keanggotaan Apple Developer
Program (US$99 per tahun). Lembaga pendidikan terakreditasi, nirlaba, dan pemerintah bisa meminta
**pembebasan biaya**: <https://developer.apple.com/help/account/membership/fee-waivers/>. Syaratnya antara
lain: mendaftar sebagai lembaga (bukan perorangan) dan tidak menjual aplikasi atau konten digital. Apple
yang memutuskan.

## Sekali saja: menyiapkan akun

1. Daftar di <https://developer.apple.com/programs/enroll/> sebagai **organisasi**; pilih opsi *fee waiver* bila
   memenuhi syarat.
2. **Certificates, Identifiers & Profiles → Identifiers → +** → App IDs → App → Bundle ID (Explicit):
   `id.ac.unisvet.vinuveti`.
   (Mau nama lain? Ganti dulu di `web-app/capacitor.config.json`, di `web-app/ios/App/App.xcodeproj/project.pbxproj`,
   dan di `.github/workflows/ios.yml`. Setelah aplikasi terbit, Bundle ID tidak bisa diubah.)
3. <https://appstoreconnect.apple.com> → **Apps → + → New App**: iOS, nama "Vinu & Veti", pilih Bundle ID tadi.
4. **Users and Access → Integrations → App Store Connect API → Team Keys → +**, akses **Admin** (diperlukan agar
   Apple bisa menandatangani aplikasi secara otomatis). Unduh file `.p8` (hanya bisa sekali).
5. Di GitHub: **Settings → Secrets and variables → Actions → New repository secret**:

| Nama | Isi |
|---|---|
| `APPLE_TEAM_ID` | Team ID (developer.apple.com → Membership details) |
| `ASC_KEY_ID` | Key ID dari langkah 4 |
| `ASC_ISSUER_ID` | Issuer ID di halaman yang sama |
| `ASC_KEY_P8` | Seluruh isi file `.p8` |

Jangan kirim file `.p8` lewat chat atau menyimpannya di repo ini.

## Membuat build

GitHub → **Actions → iPhone app → Run workflow** → isi versi (mis. `1.0.0`). Tombol ini muncul setelah file
`.github/workflows/ios.yml` ada di `main`. Setelah selesai diproses Apple, build muncul di App Store Connect → TestFlight.

## Uji coba di iPhone sendiri (tanpa akun berbayar)

Setiap perubahan proyek iPhone membuat file IPA uji coba: GitHub → **Actions → iPhone app** → build terbaru →
**Artifacts → VinuVeti-uji-coba-ipa** (tersimpan 14 hari). Ekstrak ZIP-nya, lalu pasang dari Windows dengan
[Sideloadly](https://sideloadly.io) memakai Apple ID gratis (sebaiknya akun cadangan). Berlaku 7 hari, lalu perlu dipasang
ulang. Hanya untuk mencoba, bukan untuk dibagikan.

## Tahap 1: TestFlight

App Store Connect → aplikasi → **TestFlight** → buat grup **External Testing** → tambahkan build → kirim ke
Beta App Review → aktifkan **Public Link**. Penguji memasang aplikasi TestFlight, lalu mengetuk link itu.
Maksimal 10.000 penguji; tiap build berlaku 90 hari.

## Tahap 2: Unlisted App

Setelah dicoba dan stabil:

1. Lengkapi halaman App Store: tangkapan layar, deskripsi, App Privacy, umur, dan URL kebijakan privasi
   (`https://vinuveti.unisvet.ac.id/privacy-policy.html`).
2. Di **App Review Information → Notes** tulis bahwa aplikasi ini untuk *unlisted distribution*, dan **lampirkan
   gambar stiker QR** serta cara mencobanya. Tanpa stiker, peninjau tidak bisa melihat fitur AR-nya.
3. **Add for Review → Submit**.
4. Kirim permintaan di <https://developer.apple.com/contact/request/unlisted-app/>.

Permintaan ditolak bila aplikasi belum diajukan ke App Review atau masih berstatus beta. Setelah disetujui,
Apple memberi link App Store: siapa pun yang punya link bisa memasang, tetapi aplikasi tidak muncul di pencarian.

## Memperbarui

- **Konten:** cukup **Publikasikan**, tanpa build baru.
- **Kode / tampilan:** jalankan workflow lagi dengan versi lebih tinggi, lalu ajukan ke App Review.
