# 高画素素材の逐次取込みと表示資源の所有

Status: **DIRECTION ACCEPTED —2026-10-31 PO「その方針で改善してください」。具体境界を独立レビューし接続済み。最終検証と残件はtodo。**

通常の負荷は、圧縮ファイル容量の一律拒否ではなく、項目単位の取込み、実際の縮小
プレビュー、原寸表示の所有、非表示資源の解放と同時保持量で制御する。原本を保持する。
これは旧128MiB／2GiB／3GiB案の批准ではなく、新しい容量・速度・全PC成功の保証でもない。
専用PC候補の同じ品質改善unitとして実装する。公開・iPhone合格・新wireは含まない。
通常修正の既存実行証拠は差分資格を残して再利用し、必須最終チェックは統合後に1回行う。

## 1. 利用者の結果と不変条件

代表的な私的Ki84を、変換→記録と模型を読む→画像の原寸確認→編集→ファイル保存→
別環境への受渡し・返送→復元・cold／オフライン再開まで通す。原ZIPと、選ばれた模型・
画像のbytes、座標、記録、既存recipe／ID／receipt／履歴と用途別の共有範囲を保持する。
縮小画像はUI専用であり、元画像の置換、保存事実、受入れ証明、共有payloadに使用しない。

Caption先行閲覧と準備済みの3D操作を維持する。準備中・待機・失敗は対象の近くへ出し、
既存の再試行を使う。新しい管理画面・容量設定・起動モードは追加しない。編集command、
保存・publication・復旧の安全fenceを表示cacheで代替しない。全原本のcanonical検査を省かない。

## 2. 実データと、容量を分ける理由

原ZIP94,063,937B、82通常entry、展開97,537,289B、最大entry38,100,952B。
GLBは8192² JPEG2枚と4096² PNG1枚、4texture宣言（PNGを2宣言が参照）。
固有RGBA8の算術576MiB、4宣言のmip込み要求量894,784,848B。geometry検査量は約2.95M。
専用Chromium156／RTX5080の隔離実測では原寸decodeとuploadに成功したが、製品経路や
一般端末の合格ではない。原本hash・詳細な私的監査は公開物へ含めない。

圧縮ZIP、展開byte数、parser work、native decode、一時buffer、保持bitmap、GPU texture、
thumbnail cache、保存先の余裕は別の条件である。窓数だけでは単体巨大画像／GLBを制御
できず、thumbnail初回生成にも原寸decodeが必要な場合がある。残RAM／VRAMを正確に
取得できる前提を置かない。資源intentの予約はブラウザ内部全RAMの測定・保証ではない。

## 3. 変更するportsとimport境界

| 境界 | 役割・所有 | 変えないもの |
|---|---|---|
| assets/zipioのverified catalog | immutable Blob＋順序付きdescriptor、全entryの逐次CRC/hash/sniff、再open、AbortSignal、冪等dispose | 既存のnative STORE＋manifest reader、旧readZipEntries callers |
| projectFilesのLociMyu専用catalog adapter | descriptorから既存XLSX／CSV／LociMyu解析へ接続。本文配列を保持しない | legacy ImportPlanへ空／偽bytesを渡さない。source順・候補順・diagnostics・basename規則 |
| LociMyuSource／Conversion／Mapping | 原本Blob、compact facts、restartable body handle。選択entryだけを一時buffer化して解放 | receipt／sourcePath／mapping／preimage／recipe／ID／再評価の意味 |
| PC raster条件のtyped数値projection | PNG/JPEG単体・model画像work・JPEG scanをgeometry／animationから分離。既存FileValidationLimitsへ任意のflat正整数として渡す | nested object／runtime ownerをlimitsへ入れない。旧caller未指定のexact defaults |
| viewerのresource port | package／storage／UIを知らない予約・native作業queue・所有lease・解放 | core/platform/viewerからuiへimportしない。資源予約をdata authorityにしない |
| validationRenderのresident port | canonical全検査と、可視template／GPU residencyを分離。非表示・未使用templateを退避し再読込 | 未検査のmodelをreadyと偽らない。現在の必要なpreparation／保存fence |
| UIのMediaPreviewResources | workspace1個。immutable display identityで共有thumb、原寸modal1個 | 元画像・native動画音声・原寸GIF/WebP・zoom状態・本文／窓の配置 |

新module/import境界を作った時点でsceneCore.testを早期実行する。既存assets/io cycleを
広げず、LociMyu adapterから既存のreadonly解析を使う。新依存は追加しない。

2026-11-01具体化：runtime ownerは既存のcallable `PngDecoder` portに任意のreadonly
`rasterResources`として明示注入する。hostが検査decoder、変換proof、render／preview、UIへ
同じworkspace ownerを渡す。limits／source metadata／proof入力keyにはownerを含めない。
未指定の旧callerは既存動作を維持する。viewerの`rasterLoadScope`は実loaderの
`begin(done,error)` callbackだけをqueueし、180／186のengine objectやURL、画像optionsを
作り替えない。各loaderの既存bitmap trackerが保持を所有する。scope取消／失敗では
そのscopeのqueued／native jobをdrainしてからmodel予約を返し、workspace全queueを
閉じない。native permitとmodel-stage FIFOを別にし、外側stageから同じpermitを再取得しない。

## 4. 逐次ZIPとLociMyuの所有

原本は入力時にcaptureしたBlobとする。catalog descriptorはentry index/path、検査済み
actual byteLength／SHA、必要なsniff事実のみ。全model/image bytes、ImportedFile.data、
LociMyuBody.bytes、ValidatedGlb.bytes、mapped.blobs配列を計画の寿命へ残さない。

catalogの例示portは `withEntry(path, consumer, signal)` とrestartable body source。
zip.jsのstrict read＋checkSignatureがEOFまで完了して初めて成功とする。streamを返した
だけで検査済みとは扱わない。実byte数をchunk転送より先に計上し、宣言sizeとEOFの一致、
CRC、expected SHAを確認する。prefixがchunk境界で分かれてもsniffし、source-only／未選択
entryも最後まで検査する。中止したscanは不完全であり、再利用しない。

圧縮総容量に新しい128MiB枠を作らない。既存DEFAULT_ZIP_LIMITSの20k項目・展開2GiB・
単一entry1GiBを実展開の安全条件として使う。LociMyuがmaxFileBytes64MiBをZIP総量へ
流用していた狭枠を外す。選択payloadのparser条件、既存Project原本合計512MiB、保存先と
publication条件は別に維持する。メタデータの単一read64MiBはZIP総容量制限ではない。

| 実行条件 | 今回置換する範囲／残る範囲 |
|---|---|
| 外国形式ZIPの圧縮容量64MiB | 廃止してBlob/catalog＋全entry逐次検査へ。保存済み原ZIPの再検査にも同じ方式を使う |
| 実展開2GiB／entry1GiB／20k | 既存ZIP安全条件を維持。圧縮容量やRAMの保証には読み替えない |
| 非GS単体64MiB | 今回は既存parserのbuffer処理条件として残る。別のZIP総量制限へ移すものではない。Ki84の最大38,100,952Bはこの条件内 |
| Project原本合計512MiB | 現行の実行契約として残る。私的原ZIPをここへ移設／加算して別経路で拒否する変更はしない |
| PNG/JPEG画素／画像work | PC向けの下記raster条件へ分離し、新規／変換／再開／受信／出力／復元へ同じpolicyを渡す |

したがって「すべてのファイル容量制限をなくした」とは報告しない。まず同じKi84を一連で
扱う範囲を閉じる。単体parserやProject枠を越える資料の追加対応は、窓数の保証にせず、
別の段階読込／保存先条件として残す。一方向だけ通り再開・共有で拒否する差異を作らない。

既存path traversal、NFC/case／file-directory衝突、entry type、nested archive等を保持する。
現在のzipioに明示的なratio／encrypted／overlap app guardがあるとは記載しない。暗号化は
未対応として明示拒否。strict zip.jsのheader整合・全entry CRCを使い、新しいratio閾値を
容量保証として追加しない。実展開・処理work・取消・Quotaの失敗を区別する。

workbook候補順、preflight失敗candidateのappend順、selectedSourceIndex、raw analyzer
 diagnostics、fingerprints順、CSV mapとpath/basenameの意味を小規模の旧／新oracleで一致
させる。bodyのinspectionは必要entry1件ずつ。再評価・作成retryでは新しい一時所有を得る。
取消・再選択・画面終了はgenerationとAbortSignalで古い結果を破棄し、codec作業をdrain／
cancelしてからreaderを閉じる。解放済みhandleや失敗Promiseからpublishしない。

persistの順序とlease範囲を保持する。project underWriteLeaseはreceipt→既存private原本の
exact比較、またはstream保存→保存原本とのexact比較→initial記録までで解放する。
解放後にreceipt/initialを再readしてretained semantic検査を行い、CAS putはorigin-store自身の
 authority、Session初期化／recoverはSession自身のproject境界を使う。外側の同Project leaseを
保持したままSessionをawaitしない。両streamのchunk境界が違ってもbyte-for-byteで両EOFまで
照合し、SHAだけに置換しない。既存receiptや作成先が違えば、既存作業を変更しない。

cold再開／変換説明出力でも、保存原本のhash・size、全entry CRC/hash、選択した表・模型・
画像のsemantic検査とreport/mapping/initial proofの照合をやり直す。OPFS/native Blobと
MemoryFSの全copy fallbackを区別し、後者へ同じ省メモリ効果を主張しない。

### 4.1 Reviewの同一Scene準備内の受け渡し（2026-11-16）

既存のimmutableな選択原本と表示所有期間内で、GLBの初回完全検査から
最初の描画準備へ、bytesを除く検査済み事実だけを一度渡す。宣言の完全一致と
新しい原本SHA／size照合・本体読取は維持する。使用時と表示データの解放時に
事実を破棄し、以後の要求は従来の完全検査を行う。Point／GSの既存所有は変えず、
展開済み配列を含むMeshSourceの再利用へは広げない。

型情報は既存の`projectFiles/glb`の`ValidatedGlb`を型専用で参照する。静的なimport
境界はこの1参照だけを明示し、実行時依存や一般的な型参照の免除は追加しない。

Reviewでは選択Sceneの表示対象が既に確定しているため、既存residentへその需要を
初期準備前に渡す。検査・デコード直後に不要と判断して解放し、同じ表示のために
再準備する往復を省く。複数モデルのcanonical検査順・後続検査前のraster解放・
資源予算・非表示時の解放・旧Sceneの終了後に次Sceneを準備する順序は保持する。
初期化中は可視対象の保持だけを指定し、background再準備はblockingなcanonical検査の
成功後に有効化する。途中のモデルが失敗したとき、返却前のownerを持たない再読込を
始めない。既存のprogressive経路は返却したready／idleの所有内に留める。
通常Projectの全Scene検査や、画面間／Scene間のdecoded cacheへ広げない。

同一入力のPC／touchで準備・content・decode・3D使用可能時点を測定し、初回検査、
宣言／原本不一致拒否、一度の消費後と解放後の再検査、非表示・終了・失敗の解放、
複数モデルの予算と途中失敗時の再読込禁止、コピー／保存／再開の既存試験を確認する。契約・保存形式・
検査時点の例外は追加せず、実行結果と効果の判定はtodoに記録する。

### 4.2 共有シーンの閲覧順序（2026-11-17）

共有ファイルの全体照合、snapshotの構造・能力・参照、対象Sceneと本体容量の確認後、
そのSceneに所属するタイトル・本文だけを検索・閲覧できる。素材検査と表示準備は
従来の順序で行う。途中で失敗した場合は、確認済み本文と失敗した操作の再試行を
同じ画面に残す。編集コピーと既存Projectへの追加は、全検査に成功した閲覧画面から行う。
完了時は入力中の日本語を待ち、同じファイル・Sceneに限って読んでいる位置を引き継ぐ。
失敗後に別Sceneを選択した場合は、そのSceneの本文へ切り替える。

共有先のコンパクトなタッチ画面では、縮小画像から続けて原寸画像を開く際に
退避済みモデルをその間で再準備しないよう、画面の再表示要求をまとめてよい。
原本読取前の資源解放・終了待ち、キャンセル時の解放、共有ファイルの照合は保持する。
入力、写真表示、同じ3Dへ戻るまでを一連で計測する。ピン座標・倍率と開始視点は保存値を使い、
シーン別の検索・選択・スクロール・窓配置は開いている同一共有ファイル内でのみ保持する。

### 4.3 写真から同じ共有モデルへ戻るときの画像検査

退避後は原本を再度照合し、全画像の構造・画素予算と原寸の実デコードを確認する。
既に完全検査した共有モデルを再表示する場合に限り、内蔵JPEGの寸法検査では
ブラウザの ImageDecoder が返す完全な第1フレームを、そのまま原寸で照合して閉じてよい。
色空間変換を `none` に固定し、リサイズや表示用RGBA画像への
変換を要求しない。対応しない環境では既存の原寸検査を使う。未完了・寸法不一致や
デコード失敗を成功扱いしない。元のCPU予約、順次解放、実180の解放後に実186で
表示する順序は保持する。写真、初回の受入れ、保存・復旧の検査方式は従来どおり。

同じ原本・写真・視点で、PCとタッチ画面の実ドラッグまでの時間、モデル画素、
ピン座標、デコード同時数、写真中と復帰時の生存資源を比較する。

### 4.4 編集中の写真から同じ3Dへ戻る場合の限定評価（2026-11-22 承認）

Ki-84の新規取り込み後、タッチ画面で機体を回し、天蓋の写真からピンへ戻ると、
写真を閉じてから最初のドラッグが反映されるまで数秒かかる。§4.3と仕様07jで
共有シーンに限定した方法のうち、旧Threeの表示照合に使うJPEGだけを、同じ編集画面で
再表示するときにも比較する。元のサイズで完全にデコードしたフレームの寸法と
画像参照を照合し、閉じた後に現行Threeで表示用画像を展開する。非対応環境は従来の
読込を使う。失敗・寸法違いは成功にしない。

対象はこの画面で完全に検査して実際に表示した通常GLB。写真からの復帰1回に限り、
同じ編集世代・シーン・表示モデル・完全なRepresentation宣言に結び付ける。
ファイルの長さ・SHA-256、全画像の内容・上限、旧新の面・材質対応は従来通り照合する。
保持できるのは復帰の対象を識別する情報だけとし、写真表示中の3D画像・GPU資源は解放する。
初回読込、別シーン、モデル差し替え、編集世代やモードの交替、読込失敗、表示中断、
保存・復旧からは従来経路を使う。元データ、保存形式、配布先は変更しない。

写真から3Dへ戻る途中で別の操作に移ったら、その表示専用の本体読み出しを中止する。通常のJPEG入りGLBの画像検査では、処理中の画像を解放して次の画像の準備を止める。中断した検査結果は採用せず、次の表示要求で改めて検査する。

比較には同じKi-84・写真・画面サイズ・カメラ操作を使う。実回転までの時間と最初の
ドラッグ応答、モデル画素・原写真・視点・64ピンの一致、同時デコード数・資源解放を
確認する。PCでの不要なモデル再準備、未対応ブラウザの経路、原本変更・中断と保存後の
再開も検証する。原寸・安全性・端末負荷を保ち、実操作で効果が認められた場合だけ接続する。

最初の接続候補は、コンパクト表示で1つの通常GLBを描画した直後の写真復帰とする。画面は原写真の表示と利用者の「3Dでピンを見る」を伝え、viewportは描画したピンとモデル宣言を照合する。画像準備側は同じ要求の開始・終了を照合し、シーン、世代、対象、モードが変わった結果を採用しない。通常の再試行と初回読込は従来経路を使う。

専用Chromiumの390×844画面でKi-84の同じ原写真とカメラ操作を繰り返した。新規環境を各回用意した比較は3回の中央値が8.73秒から7.90秒。同一環境を毎回再開し、順序を入れ替えた比較は7.73秒から6.16秒だった。新規環境の1組は0.27秒遅く、実行ごとにばらつく。原寸8192×8192のJPEGフレーム2枚の解放、64ピンとカメラ、元写真のSHA-256を照合した。元の姿勢で撮影した390×656の3D画像は全画素一致した。これはPC上のタッチ相当環境の観測で、実機のメモリや待ち時間の保証は含まない。

### 4.5 編集画面で同じ部位に戻るときの原寸JPEG内容検査（2026-11-22 条件付き評価を承認）

§4.4の条件を満たす1回の写真復帰で、描画前に実行する保存済みモデルの表示用内容検査にも、共有画面で使用する原寸JPEGデコーダーを試す。対象は、同じ編集世代で検査・表示済みの通常JPEG入りGLB。検査要求に明示的にデコーダーを渡し、他の読み出しに影響する共有フラグや画像キャッシュを作らない。

元の画像構造・向き・全画素のデコード・寸法・メモリ予算を確認し、描画より前にフレームを閉じる。非対応ブラウザは従来のデコーダーを使う。途中で表示要求を取り消した場合と検査に失敗した場合は結果を採用しない。初回の取り込み、通常再開、書き出し、復旧は既存の検査を使う。

採用条件は、同じKi-84での実ドラッグまでの短縮、全描画像素・原写真・視点・ピンの一致、同時展開量・解放、途中取消・非対応環境・保存再開の確認とする。初回は動作を検証したChromiumに限り、判別できない環境では従来の検査を使う。Safariでの接続条件には実機でのピークメモリ、反復した際の解放、タブ切替・再開を含む。独立した評価ビルドで同一Chromiumの実行順を入れ替えた各3回の中央値は3.98秒／3.62秒。これは候補を絞るための値である。

Ki-84の編集画面で原寸写真から同じピンに戻り、ドラッグで機体が動くまでを測った。専用Chromiumで同じ環境を再開して順序を入れ替えた3組では、従来4.52／4.62／4.28秒、候補3.84／3.69／3.64秒。新しいブラウザから毎回取り込んだ3組では4.42／4.13／4.13秒、候補4.27／4.20／3.60秒で、中央値は0.08秒長かった。内容検査の中央値はどちらの条件でも短縮した。同じモデルの写真から元の部位に戻る操作に限定して採用する。取り込み直後を含むすべての回での短縮は保証しない。

PCとタッチ相当の同じ姿勢で変更前後の3D画像は全画素一致。タッチ相当では大型画像の同時デコードは1件で、保持した大型画像の最大合計は両方式とも150,994,944画素。写真を読む間と操作終了時は0枚だった。この値はブラウザやGPUの使用メモリの実測値ではない。Chromiumと判別できない環境、原寸デコーダーのない環境は従来方式で完走した。実機iOSの検証は別に行う。

### 4.6 写真と同じ部位の往復中の描画休止（検証16、承認済み）

§4.4、§6、§7.0と06e §11.5の非表示時の解放に次の例外を加える。
編集画面で表示済みのピンから写真のある記録へ移る間、同じ画面の単一の
描画済みGLBだけを休止できる。既存の表示用所有者、予約、カメラ、GPU上の
表示を維持し、フレーム更新と入力を止める。別の描画先や復号画像キャッシュを
追加しない。PCで背面が表示中なら従来の表示を維持する。

- 休止中は同一世代・シーン・ピン・配置先と座標系を要求する。再開前にも
  モデル・材質・座標と準備状態を確認する。再利用時は再要求や再転送を行わず、
  サイズとカメラを同期して描き直す。視点変更に必要な細部の更新は維持する。
- 進行中の転送、操作中、別の編集、対象変更、タブ非表示、破棄、資源不足、
  描画異常では通常の解放と再準備に戻す。内部の休止判断用の目安として
  常駐テクスチャ、形状、写真処理の各負荷を制限し、原寸の大きい写真は
  展開前に休止を解除して解放を待つ。対象はタッチ用の狭い画面で写真だけが
  添付された記録とし、既存メディアの選択時も解放する。入力前に描画処理を
  待ち、寸法確認後に追加の解放が必要な場合だけ、画像入力の順番を維持して
  ネイティブ展開の枠を取る前に待つ。解放側はこの入力の枠を使わない。
  入力、画質、端末メモリの保証値は変更しない。
  WebGL消失時は失効した資源を再使用せず、復旧通知後に既存の再試行操作を使う。
- 同一条件のPCとタッチで複数往復、ピン・視点・画素、待ち時間、再転送、
  過大な写真、対象変更、消失と復帰、保存と再開を確認する。
  原本、保存・復旧の検査、Wireは変更しない。実機Safariは別に確認する。

## 5. workbook補助部品の限定受入れ

全XML/.relsをfatal UTF-8で読み、DTD/ENTITY・合計XML bytesの既存guardを維持する。
workbook/sharedStrings、全.rels、resolved sheet targetを拡張子や配置場所に関係なく厳密検査
する。既存xl/worksheetsも維持。sheetの列重複・範囲・行・shared-string参照を省かない。

消費先ではない `xl/drawings/drawing[0-9]+.xml`、`xl/theme/theme[0-9]+.xml`、
`xl/persons/person.xml` だけ、解釈しないsource-only部品としてnamespace prefixを許す。
未知部品の例外は増やさず、外部relsやnamespace付きRelationshipで参照検査を抜けない。
原本は保持し、補助部品をcanonical tableや描画への指示として解釈しない。

## 6. PC raster検査とruntime資源

PNG/JPEG専用の単体guardは実測済8192²＝67,108,864画素。単一GLB画像検査workはその3倍、
201,326,592画素を初期内部条件とする。これはresident RAMとは別で、各画像の構造検査と
実decodeは順次closeする。geometry maxValues8M／JSON4MiB／items100kと、WebP/GIFの
既存animation/frame workを広げない。JPEG scanはencoded byte処理として独立した有限
条件へ移し、geometry8Mを流用しない。初期scan条件はencoded byteLengthの2倍＋64KiBとし、
実コードのchargeと境界試験で過少・過剰計上を確認する。これは新codecの受入れ保証ではない。
旧callerは旧maxPixels/maxValuesの挙動をexactに維持する。

具体projectionは `maxStaticPixels`／`maxModelImagePixels`／`jpegScanBytesPerByte`／
`jpegScanAllowanceBytes` の4つの任意正整数。PC builderが4つ揃えて設定し、部分bundleは拒否。
PNG/JPEGだけが読み、他codecのmaxPixels／geometry maxValuesは変えない。全入口が同じ
limitsを伝播し、scan計算のsafe-integer overflowも拒否する。runtime資源ownerは別port。

modelの一時factsに、各source画像の寸法、raw RGBA8、loader bitmapのmultiplicityと
texture宣言／sampler／役割variantのmip intentを持つ。wireやprofileへ保存しない。同じbytes
や画像sourceだからという理由で別texture／bitmapのコストを0にしない。dedupは実loader
provenanceとobject identityで証明できた場合だけ行う。
全画像の構造・安全な寸法、GLB画像合算work、保守的multiplicity／mip factsはnative decoder／
Three proofを呼ぶ前に集めて計上する。拡張policyでdecode後に初めてpixelsをchargeする順序は
残さない。拒否した入力でnative decodeやGPU uploadが始まらないことを境界試験で確認する。

初期review用runtime設定は、256MiB（上の単体RGBA8）を1単位として、共有CPU raster／
一時encoded buffer intentを10単位、source texture＋既知合成target intentを8単位とする。
これは開いているworkspaceとpreview／検証／staged／原寸写真の**現在の所有**の調整値で、
Project受付cap・全RAM/VRAM保証・旧2/3GiB案の採用ではない。実装前reviewと計測で所有
見積りを確認する。geometry／SDK自身の既存work・500k・合成64MiB等は別の既存条件。

予約はnative decode／buffer materialize／texture uploadより前に取る。native作業queueと
live予約を分離し、decode完了でqueue permitが戻っても返却bitmapの予約は所有者へ移す。
bitmap.close／template.dispose／GPU disposalまでlive予約を返さない。非abortable decodeも
終了までpermitを保持し、late結果を閉じてから解放する。proof180の全CPU画像解放を終えて
から186表示decodeへ進む。in-flight1だけで全ProjectのRAM保持が解決するとはしない。
model-stageの逐次化とnative-image permitは別にする。GLTF proof/parse stageが内側の各画像
 decodeで取得するものと同じ非再入permitを保持したままawaitしない。自己stageの予約が
空くまで永久待機せず、退避しても不足する場合は局所的失敗／再試行に戻す。

非表示／未参照templateを先に退避する。全Projectに必要なcanonical検査と現在のpreparation
証明は保ち、hidden modelを検査省略でreadyにしない。保持する検査factsと、再作成できる
描画templateの寿命を分ける。可視Sceneを再開するときは同じbodyを再読込する。表示中や
staged所有が残って予約できなければ対象の表示準備だけを失敗／再試行にし、原本・記録・
前の安全な表示を捨てたり、黙ってsource画質を落としたりしない。保存を見た目だけで通さない。

初期canonical巡回で未検査modelが残る間は、画像を持つtemplateをproof値capture後に解放する。
次の検査用領域を先行表示が使い切らないためで、このraster表示は準備中のままとする。
Captionと画像なしの小Mesh／点／GSの先行利用は維持する。canonical完了後は可視demandだけ
再構築し、最後の可視templateは安全に引き継げる。本文／説明／選択だけの変更では既存
checked事実とtemplateを維持し、3Dの解放・再decodeを行わない。
表示更新が新しいresidentを待つ間、同じactive状態の再通知はpendingの表示需要を維持する。
保持中の旧表示へ需要を戻して新しいモデル／Proxyを飢餓状態にしない。実deactivationは
従来どおり需要を解放する。

compact作業パネルでCSS上3Dが非表示のときも、`WorkspaceViewportState.visible`を明示して
bridgeからruntimeをdeactivateする。`available`はSceneのmetadata解決可否として保持し、
Caption本文・検索・編集・保存の可否と3Dの表示寿命を混ぜない。省略した旧callerは可視を
維持する。初回の明示deactivateでもseed需要とtemplateを解放する一方、wide初回の
inactive update→activateでは従来どおりseedを保持する。再表示は同じposeと記録で再準備する。

#### 2026-12-17 検証14（画面に応じた仮想テクスチャ）

検証13の通常 GLB 表示で、高解像度の繰り返し色画像のうち、静的な UV と投影から
必要範囲を安全に求められる場合に適用する。粗い全体を常駐させ、画角内に入る面の
UV と画素の大きさから、各領域を原寸まで独立に高精細化する。不可視になった領域は
更新時に退役させる。必要範囲が広く境界付きの領域が従来の必要段以上になるときは
その段を使い、範囲が狭まれば分割へ戻す。画像名・端末名で分岐しない。対象外は従来の表示を維持する。
透明面・小面を捨てず、元画像から境界を越える隣接画素も取得する。同じ色空間、
アルファ、フィルタと縮小段で表示・透過判定・位置指定を一致させる。
転送中は最後に完成した表示を使用する。描画先・素材・カメラが変われば古い処理を
採用しない。新しいページと対応表が揃い GPU 完了を確認してから切り替え、旧領域を
解放する。資源不足や転送失敗で一部欠落を完了扱いしない。再試行と描画環境の
再準備を維持する。検査・保存・復旧・互換性と原本は変更しない。
別入力、境界、透明度、近接・全体・移動、取消と再準備、ピン・写真・保存後再開を検査。
全体・ページ表・ページ群・転送用領域と切替の重なりを見積もり、実機確認と区別する。
専用診断に追加するのは固定の転送段階とアプリが観測した GL エラーの分類に限る。

#### 2026-12-17 検証13（大きな画像の転送と段階表示）

検証11と同じ再読込可能な通常 GLB で単一画像も対象とする。描画用の大きな画像は
原寸・同じ色空間とアルファで検査し、帯ごとに転送する。不透明な JPEG のみ等倍の帯を取り出し、
アルファのある画像には Canvas 変換を使わない。元のサンプラが mip を使い、
帯の境界が揃う場合は、同じ GPU の mip 生成で得た粗い段をまず全画像揃えて表示できる。
カメラと UV の投影から必要な段を確認し、近接時は原寸まで自動更新する。判定できない場合は
原寸を使う。表示用の一時的な段を原本・検査・保存へ流用しない。検査・確定・復旧は不変。
形成途中のテクスチャを使わない。切替時は旧・新・一時領域を同時に予約し、切替後は旧段を解放する。
再展開用には同じ検査済み圧縮画像だけを保持する。処理中の中止・失敗・描画先の交代で
古い結果を採用しない。表示失敗は再試行可能にする。既存の上限・直列化・非表示時の解放を維持。
別の解像度とサンプラ、境界、透過、近接と全体、ピン、再表示、保存後の再開を確認し、
転送単位・同時保持量の見積りと実機の成否を区別する。専用検証の資材と再読込は配布版に束縛し、
版変更時は自動継続せず以前の記録を保持する。一般配信と端末保証は含めない。

#### 2026-12-16 検証12（初回復元のモデルと検査画像）

2026-12-18 追補　段階表示のバックアップ復元と表示準備では、
[06a](06a-first-backup-open-proposal.md) の承認済み追補を優先する。
構造と原本の検査を維持し、添付写真と埋込テクスチャの画素展開は使用時に行う。
旧材質照合、非表示時の面ごとの材質照合と位置指定専用モデルには、
検査済み画像ごとの寸法と参照を使う。照合専用の結果を描画へ渡さない。
表示を要求した面は実画像と照合し、参照不一致・展開失敗時は表示しない。
写真の縮小表示では原寸の事前展開を重ねず、原本のバイト・形式を確認してから縮小する。

初回復元の通常 GLB に限り、専有の正確なバイト配列を検査へ引き渡す。外部の配列は従来どおり
複製する。入力側は範囲を固定した同じ不変 Blob から全量を読み、長さとハッシュが一致してから、
画像ごとに照合済み範囲の部分 Blob を使える。保存側は毎回ストアで検査した読み取りを使い、
入力側のバイトや Blob を持ち越さない。画像の検査結果を新たに検査段階間で流用しない。
PNG とモデル内 JPEG の寸法検査は、従来の設定で原寸展開し、解放後に次の検査を許可する。
展開量の換算が16 MiB以上の寸法検査は、解放後も次のタスクまで同じキューを保ち、ブラウザに
制御を返す。実メモリ解放を保証する待機時間は設けない。HEIC 等で表示・変換に使う実画像の
寿命は維持する。出力、復旧、保存後の全量照合は変更しない。
同寸別内容、欠損、異常寸法、中断と再試行、入出力のハッシュ、画素、ピン、再開を確認する。
専用検証では展開要求の回数と途中終了時の最終観測を記録し、生データやファイル名は含めない。
アプリが作るコピーとネイティブの実メモリを分け、実機の合格は実機の完走を要する。

#### 2026-12-16 検証11（画像単位の転送）

検証10の再読込可能な通常 GLB に対し、複数画像の一括保持をやめる。検査済みの画像番号と寸法を使って
シーンと材質の対応を先に確定する。表示用の実画像は有効な描画先の下で1画像ずつ原寸で展開し、
寸法を照合し、同じ画像を参照する全 Texture を既存の GPU 予約・上限に従って初期化した後に閉じる。
全画像の転送成功まで表示・選択に使えない。描画先が無い間は描画準備の完了を待たず、記録を読める。
中断・失敗・描画先変更では途中結果を破棄し、再試行は検査済みの原本から行う。共有読取専用の独自経路、
occurrence と Proxy は従来の検査を維持する。画像の原寸・色・mip、保存と復旧の照合は変えない。
復元中の一時コピーは同じバイト範囲のスナップショットを保証できる場合だけ削減する。
同寸別画像・複数設定・途中取消・再表示・ピン・画素と保存後の再開を検証する。

#### 2026-12-16 検証10（可視の通常 GLB）

直前の modelContent で検査した通常 GLB の私有コピーとその画像寸法がある場合、
材質照合用の実 180 にも下記の寸法束縛を使える。180 前後の digest、画像参照、
材質・面・形状の照合は維持し、可視の実 186 は原寸デコードして寸法も照合する。
occurrence、Proxy、独立した共有ローダー、検査情報なしは従来どおり。

単一の描画環境に属する再読込可能な template では、同じ原寸画像を使う全 Texture の
転送通知後に限り、CPU 側の画像を先に閉じられる。GPU 側は同じ template の表面再生成時も
保持し、template の退避時に破棄する。通知不足時は通常の解放に戻す。CPU 予約は保守的に
維持する。描画環境消失・再作成では需要を解放し、原本から再読込する。解像度・mip・
保存・復旧は変更しない。受入条件は寸法不一致拒否、重複解放なし、材質・配置変更と
再表示、原本ハッシュ、画素、ピン、写真復帰、保存・再開の照合。実機ピークは別途確認する。

#### 2026-12-04 改訂（Proposal 3-A: 初回非表示 / 即時退避 Pass 1 における不要な表示用 Bitmap 展開の省略）

`render.model.content` が通常 GLB（non-occurrence）を全件実デコードし、各内蔵画像の寸法
（`raster.images`）および破損・上限超過の検証を完了した直後に走る Pass 1 canonical 巡回において、
対象モデルが `!wanted.has(key)`（compact で `3D` タブ非表示など）または後続の未検査モデル保持のために
`proofOnly` と判定された場合（即時に template を保持せず退避される経路）に限り、0.180 proof と
0.186 canonical 構築の双方で使い捨て `ImageBitmap` の生成（GPU/ネイティブ画像展開）を省略できる。
この場合も external URI 拒否、`bufferView` 整数検証、`blob:` URL modifier、`trackGltfImages`
(`gltf-image:${index}`)、`raster.images` と一致する正確な `[width, height]` texture source 束縛、
`assertTargetTables`、mesh/geometry/material/triangle/bounds 検証、`remember()`、および `validate()`
は省略せず全項目実行する。`3D` タブ切替等で `wanted` に含まれた場合（進行中の `proofOnly` 完了直後の
Pass 2 `scheduleDemand()` を含む）は、`proofOnly` 結果を `staged`/`templates` へ残さず退避した上で
従来どおり実 `ImageBitmap` を 1 回だけ展開する。PC wide の `wanted` 単一モデル経路、occurrence GLB、
および写真復帰経路の既存動作は変更しない。
なお、初回復元（`firstRecovery`）・backup 復元準備（`restoreDisplay`）・初期 `render` の
UI mount 前準備では、既存 `projectWorkspace` と同一の compact / 非表示判定
（`MOBILE_WORKSPACE_LAYOUT_QUERY` / `COMPACT_WORKSPACE_LAYOUT_QUERY` / `document.hidden`）から
算出した `initialDisplayVisible` を渡し、初期表示が非表示（`false`）の場合に限り
startup `resident.demand(...)` を抑止する。PC wide（`initialDisplayVisible !== false`）の
初回先行展開、全件 canonical 検査、`ready`、非表示解放、保存・復旧条件は従来どおり保持する。

非表示時の一覧の位置調整・親変更・座標追加は、Scene内のmetadata上の候補を示し、操作開始で
3Dを表示して準備する。実際の`WorkspaceSurface`は既存の可視・ready・同じSourceToken／Scene／
モデルの照合後だけ取得する。準備待ちの意図はUI内だけに保持し、取消・選択切替・更新・閉じるで
古い後着操作を捨てる。本文draftとfocusは保持し、自動確定や追加確認dialogを導入しない。
小画面で準備待ちの位置タスク自体にfocusを置いた場合は、同じ操作の座標が表示・有効になった
次の描画でX入力へ移す。取消ボタン等へ移動済みのfocusは奪わず、取消・対象変更・終了後は
後着focusも破棄する。既に準備済みの入口のfocusとIME保護は維持する。

main／previewの各actual WebGLRendererで、upload/render/initTextureの前に元画像辺と
capabilities.maxTextureSizeを照合する。context／renderer再作成後も最終guardを行う。
Threeの暗黙resizeやresize helperを原寸成功の代用にしない。通常写真の受付へ3D GPU辺の
条件を流用しない。GPU解放はsource Texture.dispose→renderer.disposeで、CPU画像の解放は
そのtemplate ownerの寿命で行う。過去Sceneのsource GPU所有も残さない。

## 7. 実thumbnailと原寸modal

### 7.0 2026-11-06承認：Safari向け同時保持の縮小

POは原本・原寸画質・offlineを保持し、thumbnail／必要時読取／同時展開量で
スマホSafariの負荷を抑える実装と自動検証を承認した。新しい端末容量保証、
原本縮小、永続的な派生画像保存、wire／schema／ID変更は含めない。

- thumbnailは既存320px／16MiB／workspace内cacheを使う。対応する画像の向きと
  縦横比を確定してresize付きnative bitmapを要求し、原寸bitmapの余分な作成を
  減らす。ブラウザ内部の原寸decode回避や実RAM上限とは主張しない。未知の向きは
  既存の正確な表示経路を維持し、失敗時に原寸をthumbnailへ自動代用しない。
- mobileの資源退避は`pointer:coarse`相当を対象にし、未cache画像のsource読取前に
  UI-only leaseを取得する。既存の非表示3D解放を呼び、同ownerの準備batch・demand・
  GSの非abortable decode／late cleanupの終了を待つ。native/input permitの内側で
  待たず、canonical検査・編集・保存・復旧の条件を変更しない。cache hitは退避しない。
  PCの通常操作ではこの強制退避を行わず、既存の算術予約と直列化を維持する。
  新規メディア追加のcanonical検査も同じUI leaseで囲み、画像追加時の検査と既存3Dが
  重ならないようにする。typed追加command・原本保存・書込後照合は従来どおり実行する。
- 原寸modal中は背後のthumbnail準備を止め、action DOM／openerは保持する。
  原寸leaseは表示中と取消後のnative cleanup終了まで保持し、旧処理の終了が新しい
  photo／Sceneを誤復帰させない。3D復帰時は同じ視点・ピン・入力を保つ。
- document非表示では3D・画像を解放し、modalの選択・同じsourceの倍率／pan・
  下書きはUI内に保持する。foregroundで同じsourceだけ再準備し、変更された
  sourceへ古いzoomや結果を移さない。原本の検査・原寸GIF/WebP再生は維持する。
- optionalな表示専用`idle()`は所属するモデル準備／GS解放だけを待つ。初期の
  deferred factory準備も含める。終了待ちを解放成功と同一視せず、cleanup失敗は
  local retryへ戻し、画像準備を強行しない。別ownerやglobal queue全体は待たない。
  画面終了で待機表示を解除しても、元のfactory生成はrootが所有し続ける。
  現表示を中断してから後着factoryの破棄と同ownerのidleまで待つ。IME待機は
  この資源終了待ちへ含めない。disposeが失敗してもidleは独立して試みる。

内部の接続は既存UI module `mediaPreviewResources.ts` の
`createMediaResidencyGate(document, changed, idle, live)`を編集workspaceと
`projectScene/reviewWorkspace.ts`で共有する。後者の追加importはこのUI-only helperへの
1辺に限定し、保存／package／harnessのauthorityを追加しない。解放失敗時のlocal retryは、
資源解放を証明できない場合の「画面を閉じて開き直す」案内も含む。

受入れ：同一8K画像＋textureの実bitmap寸法／保持・3D復帰時間を前後比較する。
Exif縦写真、共有cache、hidden／modal中の準備停止、close→即openとlate cleanup、
初期／取消中のGS準備、focus・zoom・入力の復帰、原本hash・保存／cold offlineを検証する。
ledgerは算術intentで、実RAM・GPU・background/jetsamの合格はiPhone実機へ残す。

2026-11-07の接続検証で見つけた既存契約の実装補修：

- ファイルの先頭読取とZIP識別も既存の読取取消に含める。各await後に取消・選択世代・
  contextを確認し、破棄した結果を次の判定へ渡さない。非取消native処理が終了するまで
  executeの所有を維持し、通常Projectを開く書込工程へ取消可能範囲を広げない。
  ZIP安全検査・原本・変換ID・保存先未作成という07k§5の条件を維持する。
- 閲覧ファイルから編集コピーを作成／既存Projectへ追加する間も、その閲覧画面が
  所有する3Dを既存の`setActive(false)`で休止し、`idle()`のnative cleanup終了後に
  handoffを開始する。確認・閲覧・失敗後の再試行は同じ画面で行い、失敗時は視点・
  記録を保って再表示する。解放失敗時は新しいhandoffを開始しない。保存・照合・
  公開・復旧の検査を省略／再配置せず、表示資源との同時実行だけを減らす。
  完了して画面が破棄された場合は古いrendererを再作成しない。
- owner交代時も、閉じた原寸画像／縮小画像のnative処理が終わるまで旧ownerの終了待ちを
  引き継ぐ。UIのclose・abort・DOM除去は同期で行い、その最初の終了Promiseを保持する。
  media viewer、Project UI、product／Reviewの既存dispose境界を通して`closeCurrent()`が
  待つ。繰り返すdisposeも同じ終了待ちへ合流し、別ownerや全体queueは終了させない。
  SceneのUIを作り直す場合も旧coreの終了前に新coreの3Dを作らず、解放失敗時は
  既存の終了失敗案内を表示して新規割当てを止める。UI／表示ownerの終了失敗は
  現在のselector内に保持し、参照消去後の再試行で忘れず、再読込まで割当てを再開しない。
  独立した終了処理は失敗後も試みる。保存・原本・host終了検査は維持する。
- 遅延viewportも、参照を外した具体runtimeの終了待ちを保持する。置換factoryと逐次的な
  新canvasの割当ては旧runtimeのidle終了後に行い、終了失敗は同じcontroller内で保持する。
  canvasごとにclosed／世代を持ち、古いdispose・待機中のattach・遅い失敗から新canvasを
  操作しない。非同期の準備失敗は既存の表示エラー／再試行へ返す。新しい描画方式や
  別owner・全体queueの終了待ち、永続cacheを追加するものではない。

2026-11-06の所有範囲内の整理：非occurrence GLBは最初のawait前にbytesとmetadataを
私有captureし、固定Three186 loaderへそのcaptureのArrayBufferを渡す。既に分離した
captureを再度丸ごとsliceしない。180側の証明・解放、186側の形状／材質照合、入力改変防御、
表示owner終了時の解放は維持する。別owner・非表示期間へdecode結果を保持するcacheではない。
これはSafariのRAM上限やiPhone合格の追加ではない。

写真から戻る際も、同じ私有GLBを180側へ渡せる。通常GLBでは省いた複製の代わりに
ブラウザ標準SHA-256を一回ずつ使って、同じ入力の読込前後を照合できる。画像と3Dの排他、
再表示ごとの原本検査、180の前後のdigest照合・解放、186の照合を維持する。
JPEGの圧縮データは、markerのない区間をまとめて数えてよい。検査予算を超える
最初のbyteで停止し、marker、詰め物、restart、各scanの検査と実decodeを維持する。
閲覧用シーンのGLB再要求では元Blobを上限内で一度読み切り、その専有bytesの
長さ・全量SHAを照合してから同じbytesを完全検査に渡す。初回の事実引継ぎと
GSのstream経路は従来通り。共用するのは既存SHAモジュールの専有バッファ計算だけとする。
同一写真・視点で3D復帰から実入力の反映までをPC／compactで確認する。

MediaPreviewResourcesをworkspaceに1個置く。keyはProject/resource scopeとimmutable
表示Blobのalgorithm/digest/byteLength/MIME。HEICはportableDisplay側を含める。attachment IDや
毎renderのload closure identityだけをkeyにしない。同じ写真の多窓は共有し、本文・説明・
metadata tokenだけの変更で再decodeしない。source変更時は古い結果を表示しない。

source read／ports.imageより前にthumbnail jobをqueueする。初期UI調整値は最長辺320px、
UI portは表示BlobのbyteLengthを渡し、source取得の前にencoded一時量（4倍）を予約する。
これは読み込み中の検査／copyの所有で、取得後に返却し、native bitmapの別予約へ進む。
modelも検証済BlobRefのbyteLengthから読込前予約し、同じmodel-stageでfacts／templateへ
移す。file-backed GSはこの配列化を追加せず、既存stream所有を維持する。
同時生成1、縮小表示cacheのdecoded-intent16MiB。原本の変更・新容量保証ではない。
160CSSpx／DPR2のcardを想定した内部値で、実画面の品質確認で調整する。
既存検証を通ったsourceをnative decode→小canvas→derived Blobにし、finallyでbitmap.close、
canvas寸法reset、source URL revoke、一時source参照の解放を行う。成功した原本Blob／Promiseを
projectMedia／Reviewへ永続memoしない。in-flight coalescingだけを保持する。

可視・mounted cardだけがleaseを要求する。panel非表示、picker折畳み、ページ変更、窓close、
scope変更で解放する。本文・窓の重なり順・位置・draftは保持する。独自の背面occlusion推定は
行わず、軽いderived thumbnailを共有する。cacheが埋まった場合も原寸へ自動fallbackしない。
未参照LRUを退避しても全entryがleasedで空かない場合はnative permitを持って待ち続けず、
該当cardの局所的な準備失敗と既存retryへ戻す。原寸を開く操作は残す。active originalと
利用者の明示retryを未開始thumbnailより優先し、非表示／解放済jobをqueueから除く。
実行中のnonabortable decodeは終了・cleanupまで所有し、割り込んで多重decodeしない。
既存の画像を開く操作は残し、待機／準備失敗／再試行を該当cardで区別する。

原寸modalは1つの原本sourceを所有する。thumbnail引伸ばしを原寸としない。全体／原寸／
zoom／panは同じ原本を使い、通常render／resizeではzoom保持、source切替／closeでreset。
原寸GIF/WebP再生・動画音声native controls・Exif向き・HEIC portable displayを維持する。
UI job queueがports.image内の同じnative queueを保持したまま再取得してdeadlockしないよう、
source-read admissionとnative decode permitを分ける。GLB／検証／原寸画像と共有予約を使う。

既存のWebP/GIF検査とnative-only HEICにも、`createRasterDecoders`から既存`PhotoDecoder`／
`MediaDecoders.heic`を注入する。codec・構造・animation・work条件を変更せず、同じworkspaceの
native queueとpixel／encoded intentを使い、返bitmap.closeまで所有する。HEICのtimeout／取消で
外側が先に戻っても、実native終了・late bitmap解放までpermitと予約を保持する。
HEICのowned decoder返値は、canvasへ渡す実native sourceを明示の一時portとして保持する。
width／height／closeだけのDTOやProxyをCanvasImageSourceとして渡さず、encoder終了まで
同じbitmap ownerを保持する。このnative参照はwire／record／証明へ入れない。
共通canvas encoderの任意runtime所有optionは既定を旧動作（取消時の即時cleanup）にし、
PCの資源owner付きcompositionだけ実callbackまでの保持を明示選択する。codec処理や
利用者向けの操作経路は分けず、既存standalone callerの取消契約を維持する。
HEIC構造読取には任意のruntime ownerを明示注入し、`maxValues`により制約される入力＋item本文
copyの保守的上界をparse前に予約する。重複extentを入力size一倍と見なさない。portable原本の
構造検査にも適用し、資源不足／取消を未対応codec案内へ変えない。旧owner省略時は従来動作。

画像UIは中立の`dimensions(bytes,mime)` callbackを受け、PNG/JPEG/GIF/WebP以外の既存HEICの
寸法をhost側の同じbounded parserから得る。blob.arrayBuffer用のUI予約とparserのitem-copy予約を
分け、viewerへpackage形式の依存を加えない。新codec・永続PNGの自動生成は行わない。
native成功を注入した旧unpaired HEICのthumbnail／原寸／close／取消とWebP/GIFの共有所有を
focusedで確認する。これを実HEIC対応端末での表示合格と混同しない。

### 7.1 2026-11-07 容量不足からの再試行

POの大容量・保存容量管理の方向に沿う通常補修。01eの現在ownerが持つ一時ZIPだけを
解放対象にし、失敗した解放を再試行してから次の生成へ進む。生成済み出力・CAS・
履歴・原本の削除やcold掃除は、別の具体的な保持契約なしに導入しない。

UI-onlyの`storageFeedback`はエラーの表示だけを行う。nativeのQuotaExceededError、
既存の`output-space-budget`、それ以外の破損／照合失敗を混同しない。元の例外・
復旧record・typed commandは変えず、入力・同一jobの再試行を保持する。容量不足時に
サイトデータの削除を勧めず、再開用データも消えることをその場で説明する。
ProjectSceneの選択・出力controllerと既存workspaceのcommand失敗表示だけへ接続する。
保持量の推定を保存成功や実RAM保証へ使わず、新しい容量上限・管理画面を追加しない。
同じ既知の失敗はheaderとCaption内の操作不可理由で同じ案内を使う。詳細欄では完全に同じ
状態文だけを重複排除し、異なる問題・入力保持・復旧条件を省略しない。後の異なる診断が優先する。

## 8. 受入れと実行順

- 旧／新小規模LociMyuでreport、receipt、ID、fingerprints、diagnostics、選択順をexact比較。
- CRCの末尾source-only破損、宣言sizeと実展開、暗号、path/type、UTF8/DTD/.rels、未知XMLを拒否。
  消費先を補助pathや.dataへ移した場合も厳密検査。正常な未消費補助XMLは原本に保持。
- 原本stream比較は異なるchunk境界、先頭／中間／末尾破損、short/extra/empty chunk、両EOF。
  取消／再選択／Quota／lock loss／部分保存／cold再検査と後の編集保持を既存service試験で補う。
- PNG/JPEG境界、geometry／animation不変、queueと予約の取消／late-result／返却をfocused検査。
- 少なくとも2model／Sceneの切替、hidden退避と再開、preview排他、180→186、context復旧、
  原寸画像の切替／close、資源不足→回復を小規模実renderer経路で確認。容量probeを一般保証にしない。
- wide初回seed、compact初回／切替の実deactivate、再表示時のpose保持、準備中の位置操作取消と
  target照合を確認する。FileのTab／Shift+Tabは720×500CSS／DPR2でもsticky header／footerに
  入力本文を隠さない。これはlayout倍率相当で、実ブラウザzoomの合格とは区別する。
- 高さ640px以下ではCaption一覧の最小内容高で詳細が0pxに潰れないよう、詳細行の最低高を
  240pxとしCaption task自身を縦scroll可能にする。通常高さの43%配分・一覧/詳細の同時DOM・
  内部本文scrollは保持し、Tab/Shift+Tabと適用/取消の実hit、IME/draftを確認する。
- 既存image-inspectionを拡張して本物の縮小decode、共有key、多窓／非表示解放、原寸細部、
  focus／IME／zoom保持と原本hash不変を確認。巨大往復をfieldごとに複製しない。
- 私的exact Ki84で1本の変換→閲覧／原寸→編集→外部保存→別環境→返送→復元／offlineを接続。
  原表由来4Scene／103Caption／IDなし6行／重複legacy ID4件を照合する。mediaはmapping上の
  27attachments／26unique候補と15HEIC未添付／22未解決を出発点とし、構造・実decodeで確定する。
  旧Nativeの24mediaを正解にしない。透視投影近似や07nの見た目変更は既承認規則と説明で確認。
- 最終差分の独立review、必要なDesktop／offline、frozen source/testのcheckpointと隔離検査を
  直列実行する。中断・収集のみ・旧routeを合格に加算しない。通常公開／iOSは別境界。

## 9. 旧案の位置付け

当初の圧縮ZIP128MiB／Project全template GPU2GiB／共有bitmap+scratch3GiB案は採用しない。
POはファイル容量と同時負荷を分離する方向を明示承認した。旧案と隔離probeは比較資料で、
現在の所有別runtime調整値の承認根拠や保存形式ではない。具体値の同じ数字が現れても、
旧案の自動批准とは扱わず、本書の所有・検査・実行条件を独立reviewする。
