# 復元後の出力準備における読み取り単位

Status: **ACCEPTED —PO承認2026-11-08・§5を含む限定実装とWindows自動検証完了**。
§§7–8は**PO承認2026-11-09**。§§6–8の限定実装とWindows自動検証完了。
対象は通常selected generationの読取と新しいBackupの成功表示。実機iPhone・一般公開の合格ではない。
仕様06b §6.2のZIP証拠共有範囲を拡大しない。実行証拠と残件は[todo](../../tasks/todo.md)。
今回のGS協調検査・未確認ZIP整理は[仕様10](10-gs-loading-and-output-attempt-cleanup.md)。
§10は**PO承認2026-11-10 —限定評価済み・不採用**。実時間の改善条件を確認できず、製品コードは従来経路へ戻した。

## 1. 利用者の結果と確認した問題

バックアップ復元後も、小規模な保存・一時ファイル整理・同じ出力の再開を、
復元前に近い待ち時間で進められるようにする。保存後の照合と中断復旧を維持する。

Windows専用Chromium156、合成GLB1つ・Caption1件の実OPFS経路で、復元後の
容量エラー表示が既存15秒の待機条件を超えた。条件を変えず失敗を保持した。
別の診断走行では同じ15秒条件の違反はなく、表示まで14.193秒、整理7.052秒、
同じ出力の再開からダウンロードまで6.872秒だった。機能の継続とデータ保持は
確認できたが、小規模保存10秒の開発目標を満たすとは扱わない。

診断の保存準備は10.070秒、エラー表示を含むHost全体13.739秒。復元後の
ready-before1.587秒、capture2.118秒、ready-final1.421秒、persist1.951秒、
ready-finish1.559秒。復元前の同じ走行ではHost全体2.556秒だった。
一例であり速度保証や原因の寄与率ではない。

静的追跡では、通常のselected generationのpublic FS読み書きが、それぞれの
前後で`readRestoreControls`を呼び、復元管理記録とgeneration内のファイルを
新しく確認する。これが純粋な読取の中でも繰り返される。OPFSのlist自体は既に
字句prefixに応じた枝刈りを実装済みであり、全領域走査の新規修正とは説明しない。
artifact共有ロックはgenerate終了後の表示照会で使われ、今回の待ちを新しい
ロック逆転と断定する根拠はない。

## 2. 一括判断する範囲

次の**純粋な読取1回の内部**に限り、既存のgeneration-owned readonly FS/factoryを
一貫して渡し、復元先・処理状態の確認をその読取の開始と終了へ集約する。

- それぞれ独立した1回の`MetadataProjectSession.outputReady`。
- Backup capture内の、変更しないsource／base／inventoryの一まとまりの照会。
- 1回の`WorkspaceSender.outputOverview`内の表示照会。
- PO承認2026-11-09の§7：通常selected generationのpublic `MetadataProjectSession.read`1回。

`outputOverview`は既に`withMetadataRead`を使用する。追加の外側wrapperではなく、
`jobsDirect`の`readCurrentBackup`と`availableBasesDirect`が元のSessionから読む経路を、
同じderived fs／factoryの非採用projectionへそろえる。public `Session.read`の追加は
後述§7の独立した1回に限り、overviewのprojectionとは別に終了確認後だけ採用する。

上記の各経路を接続・検証する。先に工程別の実測と読み取りの対応を取り、
効果がある経路だけを接続する。rawファイル・モデル・画像の全検査やSHA-256照合は
省略せず、06b §6.2のZIP証拠共有範囲も広げない。

**集約しない境界**：別のready呼出し、captureからpersistへの移行、個々のwrite、
write後readback、Journal書込・読戻し、publication、Selection、復旧、別コマンド、再試行、cold再開。
とくに`writeReceipt`全体をreadonly callbackで囲む案や、コマンド全体に復元管理記録を
キャッシュする案は採用しない。persistの遅さは、この案で解消済みとは約束しない。

## 3. 内部portと所有

既存`withMetadataRead`の`MetadataReadPorts { fs, factory }`を使用する。
Sessionのprivate読取、captureのprivate純粋照会、表示照会へ、同じcallback内の
portsを明示的に渡す。内部projectionはacknowledgments／lastなどのSession状態を
変更しない。`BackupSourceCapture.prepare`の前後の照会も、この非採用projectionから
確定前のplain bytes／source／descriptionだけを得る。終了監査後にのみ受理した結果を
必要なSession状態へ採用する。UIは従来どおりtyped Session／Senderを呼ぶだけとする。
viewer、保存形式、公開API、変換ID、新しい依存には変更を加えない。

実装ではSession内部のJournal／repository／scene-append／receive読取へportsを渡す。
overviewはSessionが所有する内部callback portから同じportsと非採用projectionを得る。
任意の外部FSへpublic `read`を付け替えるAPIは設けない。overviewはSession状態を採用せず、
outputReadyとcaptureは必要なcandidateだけを終了監査後に採用する。
constructorに結び付いた既存のcontent検査・CAS／media observerは厳しい検査を維持し、
その所有者を偽って付け替えない。これらが残す待ち時間は工程別に報告する。

FS・factory・ProjectRoot・mutation authority・selected generationを一致させ、
成功結果は開始／終了とも新しい復元管理情報で監査してから受理する。失敗した観測は
所有する処理をdrainして拒否し、結果を採用しない。normal selectedの既存の例外処理を
維持し、stagingの「失敗時にも終了監査」の契約を変更・拡張しない。内部FSのwriteは拒否し、stream、
factory、readonly capabilityを外へ逃がさない。返すものは確定したdata-onlyの
読取結果に限り、終了検査に成功するまでSession／画面の結果へ採用しない。
取消、lease喪失、closing、owner／selection変更では失効する。未完了のprojectionは
待ち合わせて結果を拒否し、期限切れreadはawait後にも確認する。outputReady／Backup captureの
state採用直前にも取消・editable authorityを再確認し、その確認と採用の間にはawaitを置かない。
§7のpublic readは既存の読取権限に従い、閲覧専用／復元pendingの読取へeditable条件を加えない。

`outputReady`内の純粋なJournal読取では、選択generationの管理情報監査を開始／終了へ
集約する。Journal内容・bindingの検証は維持するが、その内部の管理情報監査回数を
従来どおりとは約束しない。すべてのJournal書込・readback・publication・復旧の各fenceは
別々に新しく確認し、このcallbackに含めない。

途中の状態変更を終了時に検出する場合がある。raw FSからの外部改変が終了検査前に
元へ戻された場合（同じ長さの破損を含むABA）は、このcallbackの管理情報監査では
検出しない場合がある。保存領域のsnapshot保証ではない。この検出時期の差が判断点となる。
write-onceの管理記録、append-onlyのSelection、正規writerの排他条件は保持する。
終了検査を跨ぐ証拠の再利用はしない。
stagingで許可するconsumerの追加ではなく、normal selected generationの上記経路に限る。

2026-11-21承認の[06l](06l-local-edit-recovery-inspection-proposal.md)は、別途限定評価として
`localEditRecovery.inspect`を追加する。3回の純読取検査をそれぞれ独立させ、strictな開始・
終了監査、終了前の非採用、全物理データ照合を保つ。書込・閉鎖読戻し・通常Host再開は
集約せず、stagingには許可しない。06lの安全性・実時間の条件を確認してから採用する。

### 2026-11-11 Backup履歴行の候補評価（不採用）

同じreadonly観測内のstate／完全open／step-chain検査の重複を、検証coreを
保持して整理する候補を限定評価した。Ki-84の固定入力・独立profile・各3回の
実測では、overview中央値2.900秒→3.144秒、Host全体11.877秒→12.049秒で、
待ち時間の短縮を確認できなかった。保存・再開・素材照合は6回とも成功したが、
性能改善として採用せず、製品コード・試験を評価前の経路へ戻した。
試行差から悪化の因果関係は断定しない。public state／open／steps／downloadの
検査と既存の所有・終了監査を維持する。この記録は新しい再利用範囲の承認ではない。
診断と各回の数値・未採用の差分は既存の作業記録と私的な評価資料へ保持する。

## 4. 受入れ

- 同じ合成入力・履歴・ブラウザ・画面で、復元前／復元後の各工程を3回測り、
  管理記録の監査回数・時間と実際の操作時間を分ける。既存15秒条件と開発目標は変更しない。
- 同じ出力ID・原本／画像／モデルのハッシュ・本文・所属・配置・視点・描画設定を保持。
  整理、生成、ダウンロード、照合、閉じる操作、cold再開まで確認する。
- closing時まで残る管理情報改変・同じ長さの破損・Selection変更、lease喪失、
  別FS/factory、期限切れreaderを拒否し、古い結果を採用しない。readonly facadeを
  通じたwriteは常に拒否する。外部ABAの検出限界は上記のとおり維持・明記する。
- write／readback／publication／復旧の各監査と改変拒否を既存のサービス試験で確認。
  PC・タッチ相当・二窓と、ブラウザ／サーバー完全終了後のオフライン継続を再確認。
- 独立レビューと必要な最終チェック後にのみ開発候補へ接続。一般公開・iPhone実機合格は含めない。

承認境界：PO2026-11-08が当初の3経路の限定実装・自動検証を承認した。
public readは2026-11-09に§7で別途承認された。
これ以外はpublic I/Oごとの監査と個別承認された例外を保持する。新しい検査寿命・
書込／復旧境界の集約・製品方針・公開判断が必要になった場合だけ該当部分を止める。

## 5. 通常保存の低層I/O改善（2026-11-08）

POはファイル別のwrite／close／再照合計測と、保存・復旧の安全性を維持する改善を指示した。
これは§2の読取寿命を広げる承認ではない。すべての原本とcapture／prepared／index／Startの
個別保存・fresh readback、生成前後とcold復旧の照合、全write／Journal／公開fenceは維持する。

実装前のネイティブ計測ではwrite／closeは各数msであり、その前後には多数のnative lookupと
ancestor entries反復がある。正確な計測値・入力・比較条件はtodoへ記録する。非同期iteratorは
next待機まで測り、累積時間を実時間として合算しない。原本・本文や実パスは製品UIに追加しない。

対象prefixへ直接到達する最初の候補では、entries回数は減ったがdirectory lookupが増え、
実時間の改善を確認できなかった。これは採用根拠にせず比較証拠を保持する。

次の候補は、1回のfreshな`OpfsFS.list`の内部だけで、独立したdirectory iteratorの待機を
最大4workerまで重ねる。呼出し全体で上限を共有し、空きがなければ同じworkerで直列巡回する。
全directoryをqueueへ保持したり、再帰ごとに4並列へ増幅したりしない。同じiteratorのnextは
直列とし、失敗が分かったら新規処理を止め、開始済みの操作とiteratorの終了を待ってから拒否する。
最初の失敗を保持し、終了時の二次エラーで置き換えない。成功は全worker終了後のsort済み完全一覧だけ。

handle・entry・検証結果を別listやwrite/readbackへ保持しない。既存の字句prefixと枝刈りを保ち、
存在しない／fileで塞がれた経路の空結果、新規・削除・置換の反映と、権限／読取エラーの拒否を維持する。
callerの検証は従来どおりsort済み一覧から同じ順で行う。監査回数、管理記録のfreshな逐次読取、
正規writerの排他・書込照合・復旧順は変更しない。数値4は内部実行上限で、製品の容量保証ではない。

受入れは既存のprefix／freshness／失敗伝播試験、書込・再照合・改変拒否・中断復旧と、同一入力の
通常保存3回の前後比較（詳細probeを外した対照も含む）、PC／touch／完全終了offlineの接続試験。
深い木でもnative nextの同時数が4以下、held siblingの進行と失敗時drain／一次エラー保持を検証する。
実時間の効果を確認できた経路だけを採用する。
新しい容量／速度保証、schema、変換ID、依存、一般公開を含めない。

追加承認2026-11-10：[06f](06f-opfs-parent-lookup-proposal.md)は、4種類のreadonly読取に限り
親directoryのlocator hintを1個保持する別の方針である。上記listの寿命は拡張せず、
File／内容／検証結果と、write／保存後照合／復旧の検査は共有しない。採否・実行証拠はtodoを参照する。

## 6. Ki-84の同一素材消費と不要な再構築の評価（2026-11-09）

POはKi-84の本文編集→保存→cold再開の計測・改善と、過剰な確認／複雑化の再評価を指示した。
固定51,270,879B入力のSHA・103Caption・43素材・元3変更を基準に、現行HEADから3回計測する。
異なる時期・入力の過去値を改善前へ流用しない。実行証拠と残件はtodoに集約する。

`OriginBlobStore.openReadOnly().stream()`で検査した同じ消費を、capture／ZIP writerが再度SHAする箇所を評価した。
実file-viewへ束縛したprivate WeakMapと消費ごとのEOFで外側SHAを省略する試作は、機能試験と実ファイル往復を
通過したが、利用者の待ち時間改善を確認できず**採用しない**。全比較値・試作ソース・試験は私的評価領域へ保持する。
I/O時間の比率で実時間を補正せず、初期測定・候補・旧ビルド再対照を区別する。合格になるまで走行を追加しない。

採用する変更は次の最小限に限定する。新しいWeakMap／bounded reader／partition APIを製品へ残さず、
既存のcapture／ZIP writerとすべてのSHA照合・予算・保存／復旧fenceを保持する。

- 既存checksum readerの所有copyを組込み`new Uint8Array(input)`で作り、入力subclassのslice／species
  hookにコピーを委譲しない。元bytes・type／size／count／長さの検査、外側への所有copyを維持する。
- reader取消状態をawaitの前後に確認し、取消済みの遅延EOFから完了callbackを通知しない。
  正常EOF、AbortSignal、failure callback、upstream cancel／lock解放の既存経路を保持する。
- 同じowned durable sourceのJournal baseHeadsは、全履歴から別documentを再構成せず既存のheads getterを
  利用する。どちらも同じdocumentのsort済みheadsで、保存内容／read／検証／transaction fenceを変えない。

受入れはsubclass入力・借用bufferの所有、遅延EOF中の取消／abort／正常完了、既存の改変拒否・保存照合・
中断復旧試験と、最終採用ソースでのKi-84実ファイル保存／cold再開で確認する。
試作3回の機能PASSは最終採用ソースの合格へ読み替えない。速度向上を証明したとは扱わない。

## 7. 通常Session読取の開始・終了確認（PO承認2026-11-09）

次の候補は、通常のselected generationで`MetadataProjectSession.read()`を**1回呼ぶ間だけ**、既存の
`withMetadataRead`と所有者束縛済みreadonly portsを使う案である。当初の3経路へ4つ目のconsumerを追加する
契約変更であり、独立設計レビュー後にPOが承認した。stagingの許可consumerは増やさない。
狙うのは本文command前のread、公開後readback、初回／cold再開のSession読取である。通常の保存準備は
既に§2のscoped readerを使うため、この案でZIP生成／download自体が速くなるとは見込まない。

- その読取の開始・終了で復元管理情報、generation、factory／読取所有権をfreshに確認する。
  Journal／repositoryの読取候補は同じports内で作る。verifierの原本／内容検査は既存経路に保持する。
- `adoptRead`によるsource／provider／last／acknowledgmentの更新は終了確認成功後だけとする。
  成功後は追加awaitを挟まず同期的に採用する。開始・終了確認の失敗は外側で扱い、last／ack参照を更新せず、
  失敗を扱う時点の現在のlastに基づくrepair-requiredを返す。並行する別readの成功を古い値へ戻さない。
  未検査candidateをreadyとして公開しない。既存の読取エラー表現をthrowへ変更しない。
- 閲覧専用や復元pending時に許可されている読取を維持する。output生成用のassertEditableを流用して
  閲覧を禁止しない。命令／書込のeditable・lease確認は既存の独立した境界で行う。
- command前、write/readback後、公開後、復旧中に呼ぶ別々のreadは、その都度新しく開始・終了する。
  呼出し間の結果・body・証拠は共有せず、書込・Journal・公開・保存後照合・復旧fenceを統合しない。
- 途中の管理情報変更は終了時に検出する場合がある。既存§3と同じ外部ABAの限界があり、snapshot保証や
  途中即時検出を主張しない。終了確認の不合格は候補を採用しない。

承認後の接続条件：同じKi-84で各3回の処理別／全操作の実測、改変・欠損・Selection変更・lease喪失、
readonly／pending表示、別FS/factory、期限外／未完了reader、書込後／公開後照合とcold復旧を既存試験で
検証する。PC／touch・完全終了offlineと独立差分レビューを含め、実時間の効果がなければ採用しない。
新しい保存形式・ID・依存・容量保証・公開は含まない。

### 7.1. 同じ読取内の復元済み履歴の戻り値（2026-11-14）

再開と書き出しの重複削減指示に沿い、通常の`readCandidate`でも、その呼出し内で完了した
`readRestoredBases(entries)`の戻り値を復元項目の履歴確認に使う。既存の本文編集準備にある
`checkedRestore`と同じ扱いとし、呼出し元のports・entries・復元transaction IDに限定する。
この戻り値はbinding、元文書、manifest／inventory、全partの実バイトとheadsを検査済みである。
後続ループでは同じpartを再度開かず、保存済み現在文書のoriginalsとの全バイト比較、
公開heads、capabilityと素材参照の確認、provider検査を続ける。他の履歴項目は従来経路を使う。

同じ1回の読取の開始・終了確認を保持し、完了した候補だけを採用する。
別のread、独立したHost読取、保存準備、書込・確定・保存後照合、download、cold復旧は
それぞれ新しい検査を行う。永続cache、read間の共有、原本ZIP／body検査の省略は追加しない。

受入れは同一readで復元partsとmanifestを再開しないこと、coldでのpart／binding改変・欠損・
capability不一致の拒否、正常復旧、異なるFS／factoryと途中終了確認の失敗を既存試験で確認する。
Ki-84の実書き出し・再開と、独立した保存後照合の実測で効果を確認して採否を決める。

### 7.2. 読取専用の検査記録を1回開いて照合する（2026-11-14）

**評価のみ・未採用。** 独立レビューと改変拒否試験は通過したが、Ki-84診断では本文表示・
再開全体の短縮を確認できず、未登録／staging読取の監査が増えた。製品コードと該当試験の変更は
撤回した。以下は評価案の記録であり、現行の検査契約を変更しない。

再開・書き出しの重複読取削減指示に沿い、読取専用のcontent evidenceとOrigin receiptは、
その確認で新しく開いた同じfile-viewからサイズと全内容を照合する。既存の
`readReceiptSnapshot`を使い、予算、EOF、長さ、UTF-8、重複member、canonical JSON、
key／facts digest、CAS digest／長さ／object IDの既存検査とstream解放をすべて行う。
確認ごとのfresh openを保持し、別の確認へFile・内容・検査結果を持ち越さない。

対象は`ReadonlyEvidence.verify`からのlookupと`OriginBlobStore.inspect/openReadOnly`のreceipt読取。
`hasEvidence`のprobeは既存の選択を保ち、通常のwritable verifierのreceipt読取も対象外とする。
`inspect`を呼ぶ作成処理のinventory-before/afterも、その都度の読取専用観測として対象とする。
通常`open`の`readStored`、writer-ownedなput／verifyReceipt、genericな`readReceipt`／
`writeReceipt`、Journal／公開、保存後・download直前・復旧時の独立した検査は従来経路を保つ。
CAS実本体の存在・サイズと全量SHA、各読取のowner／終了監査を保持する。

開いた後で外部からreceiptが消失・置換された場合、同じ開いた内容の検査が成功し、
次のfresh確認で変更を検出することがある。ストレージ全体のsnapshot保証は追加しない。
壊れた・短い・長いstream、read／cancel／release失敗を再openで成功扱いせず、
元の失敗・repair表現へ戻す。allowNewEvidenceの実行・書込前後の別検査を統合しない。
未登録のstrict fallbackではstreamの各監査も保つ。初回復元も実測し、その追加負荷を確認する。

受入れは各確認で一度だけ開くこと、次の確認での変更／欠損検出、実streamの短縮・超過・
失敗、key／digest／CAS不一致、writer／通常openの独立読取、保存後改変拒否と中断復旧。
通常ビルドのKi-84書き出し・cold再開を各3回比較し、効果と安全性を満たした範囲だけ接続する。

## 8. 保存成功直後の新しい履歴1件の反映（PO承認2026-11-09）

通常の新しいBackup生成に成功した直後は、生成コマンドの同じ所有期間内で確認済みの新job1件だけを
既存の履歴表示へ反映する案である。仕様06のsame-command presentation例外は現在current-source表示だけを
許し、readonly preview以外の出力後は全履歴を無条件に再照会する。本節はその**成功直後の表示用再照会**の
例外であり、独立設計レビュー後に§7とまとめてPOが承認した。

- 新jobの行は、実ZIP全検査・durable input再検査・artifactVerified書込／読戻し・外側Session fenceと
  Sender package操作がすべて成功してから採用する。実jobのID、検証済みStartの名前、所有済みsourceのtoken、
  実出力の検査で確定したHEIC対応要件・編集者名の含有flagsを使う。編集者名そのもの、FS・Job object・digestの
  検証能力をUIへ渡さず、表示情報をサービスの許可証へ使わない。
- 既存same-command presentationの確認を再利用し、同じHost connection／FS／Session／Senderと、readyな
  source／providerのtoken・proof・publicationに限定する。変更・閉じる・unknownな状態では行を
  採用しない。stale:falseなどを推測しない。必要な事実を得られなければ現行の全照会へ戻す。
- 実ファイルの説明と名前には新jobの実際の情報を使う。生成前の説明との差があれば現行の再確認を維持する。
  原本・ZIP・completion・保護対象・download時のfresh全検査と、書込／公開／復旧のfenceは変えない。
  Serviceの通知は変更不能な値とし、Hostは既存の表示行と同じ所有copyを持つ。`stale`未確定でも、同じtokenの
  generated行について実際に観測したdownload開始は表示できる。ファイル照合済み／現在内容との一致へは読み替えず、
  それらには従来どおりfreshな照会結果を要求する。
- 変更されていない過去のjob／base表示は直前の表示情報を保持する。**過去履歴の破損を表示する時点は次の
  全照会まで遅れる場合がある**。これは意図した表示・検出時期の変更で、過去行のfresh保証を主張しない。
- 失敗、retry／中断再開、初回／cold起動、明示的な全照会は現在どおり全履歴を新しく確認する。
  Workspace等のbaseを追加する生成、選択出力、独立コピー、保存ファイル照合は今回の例外に含めない。

承認後の接続条件：既存行を欠損／重複させず、新行の説明・名前を実ファイルと照合する。HEIC／編集者名の
事前説明との差、owner切替・期限外callback・各段階失敗・retry／coldの復旧を検証する。過去履歴を改変した
場合、新fileを渡す検査は維持され、次の全照会で過去の破損を検出することを確認する。同じKi-84で3回測り、
生成・履歴照会・downloadを分けて効果を確認できた場合だけ採用する。保存形式・ID・依存・公開は変更しない。

### 8.1. 同じ保存操作で検査した完成ファイルの即時引渡し（2026-11-14）

書き出し待ちの改善指示に沿い、通常の「ファイルに保存」が新しいBackupを作った同じ操作内に限り、
実書込後の`BackupArchive.inspect`が持つ`sourceSnapshot()`を、その操作のdownloadへ渡す。
現在の約2.5秒の独立download再走査のうち、完成ZIPの再open・再解析を対象とする。
保存形式、操作項目、原本、画質は同じで、外部保存の照合済みreceiptはanchorから作らない。

`BackupOutputJob.generate`は全量の書込・close後に新しく実ファイルを開き、既存の全量
SHA／CRC／manifest・payload検査を通す。その検査結果の正確なnative snapshotだけを保持する。
後段の`validateInputs`、artifactVerified receipt、Session外側write fence、package操作の成功、
同じHost owner・接続・source token／publicationを確認するまでUIへ通知しない。
即時引渡しでは生成後のliveな保護素材・baseも新しく確認する。書込前後・公開・復旧を統合しない。

Blobは別の操作所有callback/resultへ入れ、data-onlyの`BackupPresentationObserver`へ混在させない。
job ID・archive SHA／長さ・source tokenに結び付け、通常のIDを返す既存呼出しも保つ。
UIは現在の開示と実manifestのprivacy／reader条件が一致する場合だけ、同じ要求で既存の
ファイル名・Object URL・anchor処理へ渡す。追加確認が必要ならsnapshotを破棄し、後の操作はfresh downloadを使う。
成功・失敗・取消・画面破棄のいずれでも操作ローカルの参照を終了し、次のclickへ持ち越さない。
既存のhandoff後Object URL所有・解放は保持する。

通常の履歴download、再試行、別の保存・取り込みではfreshなjob／protection／archive検査を続ける。
保存後検査から即時引渡しまでにdurable artifactの元パスが外から消失・置換されても、
検査済みsnapshotを渡し、次のfresh照会で元パスの問題を検出する場合がある。
返す内容は検査した完成ファイルであり、別bytesを成功扱いしない。引渡し前に検出した取得・
Object URL／anchor準備の失敗には、生成済みファイルから再試行できる既存案内を使う。
anchor後は既存の「ダウンロード開始」の意味を保ち、実際の転送失敗はブラウザ側の結果になる。
保存先の照合は既存の独立した選択ファイル検査を使う。RAM上の全量copyや永続cacheは作らない。

受入れは保存後検査の完了前の改変・短縮・receipt失敗・Session／package外側fence失敗・直前取消／破棄で通知しないこと、
実manifestとの不一致で自動引渡ししないこと、通常downloadが改変・欠損を新しく拒否すること。
実Chromiumのnative OPFSで、検査後の同長置換・短縮・削除に対しsnapshotの元bytesまたは
明示的な読取失敗になることを確認する。Ki-84通常ビルド各3回の実downloadとcold再開、
PC／touch・既存の中断復旧・offline・独立レビューを通し、効果を確認したこの経路だけ接続する。

## 9. 残る待ち時間の観測と操作の整理（2026-11-09）

POはPC／スマホの快適化を継続し、具体的な改善点がなくなるまで実装・検証するよう指示した。
本節は既存契約内の実行・表示の整理であり、追加の検査例外や新しい製品方針ではない。

- 任意のdata-only診断callbackで、素材ごとのopen／ZIP add、control／original add、ZIP close、
  close後のpipeline待機を分ける。固定の工程名と経過時間だけを通知し、原本path・digest・本文を渡さない。
  callbackの例外は成功／失敗・取消・返却内容に影響させず、消費順・SHA／CRC・所有copy・予算・backpressure・
  write／readback／復旧fenceは変えない。native write／closeとLong Taskは私的ブラウザprobeで分離する。
  body-addは読取／SHA／CRCとsink待機を含み、pipeline-waitはZIP close後の残りだけである。
  並行区間を合算してI/O時間と呼ばず、probeなしの操作時間と区別する。
  初回復元のfact-saveも、固定のfact種別ごとにreceipt読取・inventory前後・executor・receipt保存を
  同じ任意callbackで分離できる。通知にrecord・path・digestは含めず、保存後照合・順序・証拠の
  寿命は変更しない。receipt保存の合計を純粋なwrite時間と呼ばない。
  2026-11-12の純計算評価（GSのSH重み・行scratch、GLBの頂点scratch、復元controlの
  canonical UTF-8サイズだけを使う箇所の不要SHA）は撤回・未接続。同じ式・走査・検査境界を保った
  候補だったが、固定した実データ比較で無劣化と効果を確定できなかった。変更前にもGS復元の
  待機上限到達があり、環境負荷を原因と断定せず、失敗状態と全観測を保持する。診断追加だけを残し、
  デコード結果の共有、SHA／CRC・abort・I/O境界の省略や検査寿命の拡張は採用しない。
- 通常再開で不要な初期化案内の探索は、必要性を実測したうえでsource-lessの案内を決める場面へ限定できる。
  unknownをfalseと扱わず、その案内の前には従来のfresh探索を行う。原本／Session／内容／復旧検査は省略しない。
  今回は未採用。先行閲覧の接続で記録を読める待ちを先に減らし、初期化案内のfresh探索は保持する。
- 同じ描画観測内のピン対応付けは同じidと検査条件のままMapへ整理できる。別frameやownerへ証拠を保持しない。
  添付・描画調整のDOMとfocusは、同じ対象の操作の続きを保ち、別対象・失敗・dispose・利用者のfocus移動を奪わない。
  多数添付で説明編集を終えたときや描画設定の内容をスクロールして適用／取消したときは、
  復帰先を画面内へ戻すことまで確認する。固定フッターが見えるだけでは完了としない。
  同じ説明IDを持つ親labelがある場合、説明の位置だけをlabel全体の矩形で決め、欄名・説明入口・値を覆わない。
  実際のfocus／所有者／IME／表示・取消条件や、カメラの明示配置を変更しない。
- immutableな描画入力のtoken／pins／previewの署名は、admitDisplay成功後の各updateで（同じobjectでも）
  display代入と同じ位置に確定する。idleを含む各RAFでは保存した署名と既存serial／pose／size／backgroundを
  別々に比較し、pins全体の反復JSON化を省く。blockedNextで現署名を変えず、非表示時の保持とframe／pick／
  再入／非同期resident／camera-only通知は維持する。renderer loop、profile、描画品質、adoption gateは変更しない。

通常の直接再開にも既存01e§9のreadonly先行閲覧を接続する。freshなSession.readの終了監査成功後、Project/runと
incoming proofの一致を確認し、restore-pendingでないreadyなsource/providerから既存ResumeReading DTOの所有済み
文字列だけを任意observerへ渡す。新規作成・ファイル取込・初回復元・review-copy・repair/pending/source-lessは
この通知に含めない。source/provider/FS/command portは渡さず、受信・出力履歴・初期化案内の探索と検査は従来どおり
完了まで続ける。Hostの完成・編集・保存・復旧判断を早めない。診断通知と同様、observer失敗はHost成否を変えない。

通知先は同じopening/run/disposeの所有期間だけで既存createResumeReadingを表示し、完成後の既存IME待機と
検索・選択移送を使う。自動再開で既にreaderがある場合は通知で作り直さない。失敗・owner切替・disposeで通知を
失効させ、未完了の復旧／失敗導線へ戻す。直接再開中の閲覧・検索・本文、編集／保存port不在、遅延callback拒否、
失敗とdispose、IME／選択移送を検証する。Catalog／Hostの各独立検査やsaved編集内容の確認は省略しない。

専用ChromiumのKi-84診断では、出力中のSHA圧縮に自己CPU約2.47秒、Long Taskの最大508msを観測した
（診断1回であり速度保証ではない）。次の内部スケジューリングを評価する。raw入力chunkを検査し全量を所有copy
にしてから、同じSHAへ64KiBずつ順に渡す。内部目安8msを超え、同じchunkの残りがある場合だけ既存の
task-yield方式を用い、前後でabort／cancelを確認する。借用bytesのままawaitせず、取消後はchunkや完了通知を
返さない。raw chunk数／サイズ／全量の予算と外側へ返すchunkは変えない。

ZIP検査でも既存1MiB native読取／64KiB論理検査／block後yieldを保持し、block内の論理piece間で同じ
時間条件のtask-yieldを許す。yield後にはowner／abortを新しく確認する。CRCと各SHAに渡す全bytes・順序・
native／logical読取予算・完全検査後の採用は保持する。8msは内部の協調実行目安で、停止上限や性能保証ではない。
最初のawait前にcopyを完了し、yield中の借用元buffer改変、取消／abort／正常完了、lock解放と既存の改変拒否・中断復旧を検証する。
同じKi-84で操作全体の時間と停止を比較し、効果を確認できた範囲だけ採用する。

追加のtask境界は`core/taskYield`の純粋な内部関数へまとめ、blobStream／zipArchiveだけから参照する。
各呼出しで一対のMessageChannelを所有し、null通知後に両portとhandlerを解放してから戻る。
未対応・初期化／送信失敗・messageerrorでは作成済み資源を解放して既存timerへ戻す。
片方のclose失敗でも他方の解放を試み、解放失敗は拒否して保存や検査を成功扱いしない。
遅延／二重通知を無視し、永続queue・port共有・worker・bytesの送信は導入しない。
既存ZIPのblock後timerとすべてのowner／abort確認は維持する。task sourceの優先順やpaintを保証せず、
旧timerとの実時間・停止比較と、両port解放／失敗／fallback・保持したtask中の取消で採否を判断する。

受入れは同一Ki-84／small fixtureの実操作・処理別計測、既存の改変拒否・保存照合・中断復旧、PC／touchの
keyboard／focus／IME／切替を用いる。実測で効果のない高速化案は採用しない。新しい検査寿命の集約や弱参照の
fallback変更は本節に含めず、必要になれば独立した仕様判断を行う。一般公開・実機Safari合格を含まない。

描画の適用・取消・設定解除後は、既存の所有対象・完了条件・利用者のフォーカス移動の確認を通過した場合だけ
入力位置へ戻す。この同期focusイベントでは任意の説明を自動表示せず、結果の3D表示を覆わないようにする。
入力欄の自動スクロールとaria-describedbyは保持し、次のTab移動・説明入口・2秒hoverでは従来どおり説明を読める。
抑制は対象要素と同期呼出しの間だけとし、永続フラグ・タイマー・保存状態を追加しない。

### 9.0. 復元済みgenerationの完了readから本文を先に渡す（PO継続指示2026-11-11）

既存のdata-only先行閲覧を、openingで既に完了したfresh Session.readにも接続する。
検査結果・source/providerを後続のHostへ採用する変更ではない。実装前の境界を次に固定する。

- `BackupRestoreJob.openSelected`のarchive／Journal／Session／repository／全body／bases検査と
  closing scope.checkが成功した既存callback内で、`validatedResumeReading`から所有済み文字列DTOだけを
  同期的に作る。後で変換するためのMetadataSessionRead／source／providerは保持しない。
- generation接続が成功し、最新controlsからrestorePendingでないと確認できた通常再開だけを対象とする。
  run／proofのProject／provider tokenの一致とreadyを確認し、通知前に既存connection.checkをfreshに行う。
  新規・incoming・review-copy・first-backup復旧／失敗・source-lessは除外する。
  first-backupの目的は通常Hostへの引継ぎ前にも保持し、除去済みのflagから通常再開と推測しない。
- 外部observerをopeningの下層callback内から呼ばない。接続成功後に一度だけ通知し、observer例外は
  Hostの成否に影響させない。openingの完了readがない元generation等は、従来のHost read後へfallbackする。
  後続の独立Host Session.read、incoming照合、受信／出力／初期化の探索・検査をすべて残す。
- 既存readerとopening/run/disposeのowner、失敗時の撤去、IME完了待機、token／Scene一致時だけの
  検索・選択・focus移送を使う。既存readerを作り直さず、readonly表示から命令・保存portを渡さない。
- `validationGeneration`の任意の内部診断callbackは、完了readの通知と呼出し目的を明示する。
  Catalogはcatalog.destination、Hostはhost.destinationの既存計測名を保つ。通知の有無で目的を推測しない。

受入れは、復元済みの保存本文を持つfixtureで後続Host readを保持し、その間の本文閲覧・検索、
命令／保存port不在とIME／選択移送を確認する。opening検査／終了確認／selection失効・pendingでは通知せず、
後続失敗・dispose／owner交代・別tokenを従来の失効／handoff照合で扱う。元generationのfallbackと
各目的の除外も保持する。Ki-84の3+3比較では、一覧の出現と実際に本文を開いて読めた時点を別に測り、
保存ファイル・履歴・全素材の照合とcold編集／3Dの結果を維持する。実時間の効果がなければ採用しない。

#### 最後のProjectを開く入口の集約（2026-11-14）

再開の待ち時間改善指示に沿い、UIの最後のProject参照も既存の直接再開と同じHost入口を使う。
先に一覧のために同じProjectを開いて閉じる処理を省く。Hostの独立した全検査、終了確認、
Session.read、受信・出力・初期化探索は実行する。一覧由来の検査結果やproviderは渡さない。
一覧から別Projectを選ぶ操作と、失敗後の一覧の検査は従来どおり行う。

自動再開は読み込んだHostがreadyで中断処理を持たず、出力探索にエラーがなく、出力Jobが
generated／file-verified／cancelled／abandonedのいずれかの場合だけ採用する。
初回復元・pending・欠損・不整合・参照不正では取得Hostを解放し、一覧／ファイル選択へ戻す。
作成・自動修復・retryは行わない。タイトル・実mode・token・描画中の変更については既存の
採用条件を保つ。先行readerの所有・失敗時撤去・IME完了・選択引継ぎも§9.0と同じとする。

受入れは自動／URL直接再開、pending出力、受信中断、lease喪失、欠損、描画失敗、
dispose／古い通知、IME・検索・選択引継ぎ。Ki-84で実際に本文が読める時点と編集可能時点を
それぞれ測り、保存・cold再開と原本／履歴一致を確認する。

#### 保存済み本文の閲覧と素材検査の順序（PO本文先行指示2026-11-14）

§9.0の通知条件に、通常Hostを開く間だけの任意の本文通知を追加する。
archive／Journal／Session／repositoryを照合したreadyな現在本文を使い、モデル・写真の
全body照合とbasesの確認を続けている間も、既存readerで閲覧・検索できるようにする。
今回の計測で残るこの区間は約1秒。成功表示・編集・保存は全検査と既存のHost採用後に限る。
Catalog、復元先の選択、新規・取り込み・初回復元・pending text recoveryは対象外。

`openSelected`は、この任意通知の直前にstrictなselected controlsを新しく読み、同じselection・
tail・完了済みselected Jobでpending／handoffがないことを確認する。Sessionのready・実proof・
provider tokenも満たすときだけ、Hostの内部callbackへ渡す。Hostはその場でrunを照合し、
所有済みの文字列DTOへ変換して通常readerへ一度通知する。source/providerを後続処理の
確認済み結果として採用しない。observerの例外は開く処理を失敗に変えない。

残る全body・bases・終了時controls確認、独立したHost readと中断処理探索はすべて行う。
途中失敗、pendingの出現、owner交代では同じopeningに属するreaderを撤去する。
`show(null)`は当該openingだけを撤回でき、旧通知で次の画面を消さない。
既存readerのIME・選択・focusを保ち、採用時の実token／Scene／Caption照合を維持する。

受入れは全body検査をholdしたPC／touchで保存済み本文の閲覧・検索、命令・画像・3Dの不在、
IMEとその後の引継ぎ。素材／base照合失敗、通知前pending／selection変更、破棄・古い通知で
readerを残さず、成功・保存を表示しない。正常な全量照合・出力・中断復旧も確認する。
本文時刻の短縮を同じKi-84で確認できた場合だけ接続する。

### 9.1. 同じfreshな管理情報と出力streamの内部整理（2026-11-10）

POの本文編集→保存→再開の改善指示に基づく内部実装候補であり、実時間の採否はtodoに記録する。
§5の非採用direct-directory探索や§6の非採用SHA証拠再利用を再接続しない。
新しい検査寿命・読取省略・保存形式・依存・速度保証は追加しない。

**Native管理情報のbyte読取候補は不採用。** 下記の限定設計・故障試験は確認したが、
最初のKi-84比較では編集・保存の改善条件を確認できず、factory／WeakMap／fast readerは製品から外した。
負荷変動を補正して効果を主張しない。実測と候補ソースは私的評価領域へ保持する。
管理情報は従来のstreamで消費する。別に切り分けたZIP転送／空flushの整理も、
Ki-84の操作全体で実用的な改善を確認できず不採用とした。両候補の製品コード・依存は残さない。
以下は再接続を認める仕様ではなく、不採用候補の設計記録である。

- `platform/nativeFileSnapshot`は、`OpfsFS.readStream`がその呼出しで取得したFileと、
  既存と同形の返却viewだけを結ぶprivate WeakMapを持つ。size/stream/blobのown data descriptorを
  登録し、正確な同一view・同一descriptorのときだけ、既存上限内の全量Native byte読取を使える。
  保持するのはFile参照とview識別情報だけで、bytes・digest・検査結果・FS・権限・pathは保持しない。
  Native readerの呼出しごとに全bytesを所有bufferへ読み、結果を再利用しない。
- `restoreControls.freshControlReceipt`だけがこのreaderを使う。独立したinventoryのsize-only openと
  その後のfresh `readStream`、receiptの意味検査順・累積budget・上位の開始／終了監査は従来どおり。
  Materialize前にBlob intrinsic sizeと登録size・view sizeの全一致／既存上限を確認し、全長と
  終了時のdescriptor一致を確認してから既存のfatal UTF-8／canonical JSON／shape照合へ渡す。
  超過／不一致／読取失敗は拒否し、stream成功へfallbackしない。
- 未登録・clone・Proxy・事前にsize/stream/blobを差し替えたviewは従来streamへ残す。
  読取中にviewが変われば結果を拒否する。generationScopeのviewは常に別objectなので未登録であり、
  body／EOF前後のowner確認を省略しない。MemoryFSとcustom viewも従来の全stream検査・取消・解放を使う。
  `WorkspaceFS`の公開interfaceは変えず、factoryの製品importはOpfsFS、readerの製品importは
  restoreControlsだけへ限定する。UI・viewer・保存権限への依存は加えない。
- ZIP生成の内部identity bridgeを省いて、既存のSHA／1MiB集約transformへwriterを直接接続できる。
  外側BackupOutputJobのFS bridge、raw chunk予算・消費順・所有copy・backpressure・全量SHA/CRC・
  EOF/close/pipeline待機・失敗時のcancel/drainは維持する。OPFS writerもpending bytesが無い場合の
  空flush awaitだけを省ける。実際のwrite/flush/close/abortとその失敗は従来どおり扱う。

受入れは既存のfresh-open／inventory非消費・改変／欠損／stream読取／cleanup失敗を変更せず再利用する。
Native経路にはfull size／上限・arrayBuffer拒否・非canonical／invalid UTF-8／長さ不一致、同一viewの
差替え／getter・読取中変更の拒否、wrapper／generation viewの非適用を追加する。
借用buffer・sink失敗・取消・pipeline drain・保存後照合・中断復旧を維持し、probe無しの同一Ki-84と
大容量SH4の操作全体で効果を確認できた範囲だけ残す。物理I/O件数の削減やSafari実機合格とは扱わない。

### 9.2. 再開表示の独立した履歴照会を重ねる評価（2026-11-11）

POの全体回帰・Ki-84／50万点GSの待ち時間改善指示に沿う、既存契約内の内部scheduling評価。
独立設計レビューで新しい検査寿命・保存権限・製品方針を追加しない範囲を確認した。
**評価結果：未実装のまま不採用。** 固定61c5f9aの大GS通し試験の非重複stage残余から、
コピー作成直後のScene照会上限18.2ms、原Projectのcoldで50.3msを観測した。
最終復元先coldの残余395.6msは100ms未満の根拠にはならないが、3つの独立したreadiness検査や
約9秒のReview照会全体を省く案ではない。限定的な効果へ並列制御・故障試験を増やさず直列を維持する。
この単回の上限解析を速度改善・一般端末の保証と扱わない。以下は接続しなかった設計と受入条件である。

Hostの1回の`reloadReceive`内で、互いに依存しない`sceneAppendStates`と`ReviewEditJob.states`だけを
開始する。各照会は従来どおり独立したfresh検査を行い、両方の完了を待ってから表示状態へ反映する。
同じfs／session／接続と未終了のHostだけが結果を採用する。終了時も開始済み照会をdrainする。
失敗側の以前の表示配列とerror、Review失敗時のcompleted-child Map全破棄を維持する。
その後の`receiver.jobs`は成功したReview Mapへ依存し、`reloadOutput`は全中断状態の確定後に行う。
各照会と並列区間を別に計測し、重なる時間を加算しない。

ファイル／receipt／source／検査結果を別の読取へ共有せず、Sessionのwrite／Journal／公開／保存後照合／
cold・中断復旧の順序や検査を変えない。失敗を成功へ変えるfallbackや自動再試行は加えない。
受入れは両照会の進行・失敗後のMap破棄／以前の状態保持・終了中の結果不採用、既存の改変拒否と復旧、
PC／touchの再開・保存を確認する。同じ固定Ki-84／50万点SH4各3回の実時間を比較し、効果がない候補は戻す。
新しい容量／速度保証、依存、形式、公開は含めない。

### 9.3. ZIPのblock末尾のタスク切替を統一する限定評価（2026-11-11）

**評価結果：限定実装・各3回の実操作比較済み、不採用。** Ki-84保存は中央値17.435→17.851秒、
50万点GSは24.712→24.429秒で、実用的な短縮を確認できなかった。GSの保存済み本文表示は
6.298→7.207秒だった。小さな初回検査短縮や一部復元の改善だけでは採用しない。
元のblock後timerへ戻し、この候補だけの追加試験・応答性診断も私的評価領域へ保持した。
検査省略や新たな許容値で合格させず、実測と撤回理由はtodoへ集約する。
以下は評価設計の記録であり、製品への再接続を認めない。

POの待ち時間改善・内部cleanup指示に沿い、独立設計レビュー済みの既存契約内の評価とする。
§9の「既存ZIPのblock後timerを維持」は前sliceの除外条件であり、今回に限って下記の1箇所を更新する。
検査結果の寿命・検出時点・権限・保存形式を変える承認ではない。実時間と安全性を確認するまで採用としない。

`PackageArchive`の1MiB native block末尾で、残りがある場合の`setTimeout(0)`を、既存のone-shot
`yieldTask`へ統一する。64KiBごとのlogical piece、全bytesのSHA／CRC、raw予算、block内部の8ms協調境界、
前後のowner／abort確認を維持する。読取を省略・先行せず、既存helperの両port解放・失敗伝播・timer fallbackを使う。
共有queue／永続port／新しいcache・worker・依存を作らず、書込・公開・fresh読戻し・生成物照合・復旧fenceは変えない。
task sourceの優先順やpaint順、一般端末の速度を保証しない。

受入れは既存のtimer取消→次native block未読を緩めず、block末尾のheld yield中のabort後にも
次blockを読まず拒否する決定的試験を加える。owner喪失は既存のinspect後・終了fenceで不採用にする。
元の失敗・上限・改変・欠損・完全SHA／CRC・取消とtaskYieldのport解放／fallback試験を維持する。
同じKi-84／50万点SH4の各3回で実操作と応答性を確認し、PC／touch、offline、保存後照合・中断復旧を通す。
効果がない、取消や応答性が悪化する場合は戻す。実行証拠と採否はtodoへ記録する。

### 9.4. 本文変更の開始時に同じ内容を二度組み立てない

本文・タイトル変更を受け付ける際は、既存のSession読取の開始・終了確認の内側で
Journalの最新公開記録、DBの現在の全head、記録と素材の照合結果を一組として取得する。
DBの全headと公開headが完全一致し、終了確認まで成功した場合だけ、この命令に渡す。
未公開head、未完了処理、保存済み素材の欠損、古い編集画面は書込前に拒否する。
通常閲覧では従来どおり公開時点の履歴を読める。再開処理では現在headが保存した基点と
一致するとき、同じ所有済み履歴を基点として使う。不一致なら履歴を基点まで読み直す。
書込、保存後の全量照合、公開前後、復旧と別命令の検査は独立したままとする。
受入れは復元済みKi-84の本文変更・外部保存・再開と、未公開headを含むDBでの書込拒否。

## 10. 管理記録1件の読取を独立した単位にする

Status: **PO承認2026-11-10 —限定実装・Ki-84／50万点SH4の比較評価済み・不採用**。
機能・故障試験は通過したが、操作全体の実用的な短縮を確認できなかった。
全比較値と試作ソース／試験は私的評価領域へ保持し、製品は元のper-I/O経路を維持する。
以下は承認した評価範囲の記録であり、自動的な再接続を認めない。

### 利用者の結果と根拠

本文1件の編集、ファイル保存、再開の待ちを減らす。2026-11-10のKi-84診断では、
編集中のnative write5回が合計約8ms、close5回が約5msなのに対し、getFileは2707回、
directory取得は16305回だった。保存中はwrite58回が約299ms、close10回が約22ms、
getFile5221回、directory取得31722回だった。重複する非同期処理の合計であり、
これらを足して操作時間や改善見込みとはしない。診断と通常計測はtodoで区別する。

`readReceipt`は1件の小さいJSONを、size確認用の`readStream`と別のfresh `readBytes`で読む。
通常generationのpublic portでは、それぞれの前後に復元管理情報の全監査が入り、
1件の読取で最大4回になる。提案は、この**1件の純粋読取の開始と終了に各1回**を行うこと。
Native管理情報のbyte読取候補やSHA証拠再利用を復活させず、既存のreadonly portを使う。
速度目標・対応容量・保存形式・依存は追加しない。

### 厳密な範囲と検出時期

- 対象は既存のnormal登録を持つgenerationの`readReceipt`1回だけ。`BackupRestoreJob.openSelected`の
  接続に加え、`openValidationGeneration(create=true)`が既に登録している元世代
  （`generationId:null`／`allowCreate:true`）も含む。登録対象を増やさず、stagingは含めない。
  既存`withMetadataRead`へ渡す
  callback内で、derived fsを使ってsize-only open、別のfresh全量読取、長さ確認、fatal UTF-8、
  duplicate member拒否、予算・canonical JSON検査をすべて実行する。成功結果は終了時の
  全監査が成功してから返す。内容・digest・File・FS・監査済み証拠をキャッシュしない。
  callback自身が失敗した場合は、成功結果を返さずnormal `readOperation`の既存の例外処理を保つ。
  この場合の終了監査を新しく保証しない。stagingの失敗時closing契約も変更しない。
- 既存の読取権限を維持し、readonlyの閲覧へ`assertEditable`条件を加えない。
  読取owner・selected generation・scopeの失効は既存の確認で拒否する。mutation lease喪失に
  対する書込拒否は、既存のwrite／`underWriteLease` fenceで維持する。
- public/default portのper-I/O監査は変更しない。root/custom FSは従来動作、stagingは
  未承認consumerとして従来のstrict fallbackへ残す。既存のnamed読取に渡されたderived fsは
  登録対象でないため、既存の外側closing監査を使い、新しい入れ子の監査や登録を追加しない。
- `writeReceipt`全体を囲まない。前値の読取、実際のwrite、書込後のfresh読戻しは別々の段階。
  前値と読戻しの各`readReceipt`の内部だけが対象であり、両者を共有・統合しない。
  **書込後の読戻しの成功結果も、全bytes検査と独立した開始／終了の全監査を通過してから受け入れる。**
  `underWriteLease`、個々のwrite前後、Journal、publication、Selection、保存後の実ファイル照合、
  ダウンロード直前の新しい照合、中断復旧の外側境界は維持する。
- 変更点は管理情報の検出時期。size確認と内容読取の間の管理情報改変は終了時に検出する場合がある。
  終了監査まで残る復元管理controlの同じ長さの破損・Selection変更は拒否して結果を返さない。一時的な外部改変が
  終了前に元へ戻るABAは、この単位の監査では検出しない場合がある。snapshot保証は追加しない。
  読取対象のreceipt自身がcanonicalとして有効な別値へ変わった場合は、`readReceipt`単独で
  意味の正誤を保証せず、従来のcallerによるJournal・参照・期待値照合で判断する。
  `writeReceipt`の書込後比較も従来の`json`全値一致を維持する。
  これは§4の「これ以外はpublic I/Oごとの監査」への、PO承認済みの限定例外である。

### 受入れと採否

既存のgeneration／persistence／Journal／output／復旧試験を再利用し、次を追加・確認する。

- size用openと内容のfresh再読取を維持する。対象receiptの欠損・過大size・読取失敗・非canonical・
  invalid UTF-8、復元管理controlの同サイズ破損、終了時Selection変更、読取owner失効・disposeで
  成功結果を採用しない。有効な別値への差替えは既存callerの期待値照合で拒否する経路を確認する。
- 既存のreadonly facadeへwriteできず、callback由来portが期限後に使えない。並行する別の
  public読取を軽量化しない。既存named読取は余分な入れ子監査を増やさない。
- write失敗、torn receipt、書込後の読戻し改変、読戻し終了監査失敗を拒否する。次のJournal／
  publicationへ進まない。書込権限喪失も従来どおり拒否する。改変した既存記録を上書きして修復扱いにしない。
- staging／未登録FS／原本の読取、書込・確定・復旧の監査を変更しない。改変拒否、受信中断、
  元ファイル再選択、手元編集保持、返送、cold再開を既存の代表経路で確認する。
- 同一Ki-84・50万点SH4を独立した専用Chromiumで各3回比較する。本文適用、ファイル生成、
  実ファイル取得、記録の先行表示、編集可能、3D表示を分ける。機能試験合格だけで採用せず、
  操作全体で効果と安全性を確認できた範囲だけ残す。新しい許容遅延や再試行で合格させない。

実装時はrootのcheckpoint、PC／touch、専用offline、HEIC隔離、独立最終レビューを行う。
実機iPhone／Safariの合格・一般公開は含めない。効果がない場合は内部変更を取り下げ、測定を保持する。

## 11. 全体調査で確認した同一操作内の重複（2026-11-15・限定実装）

POの「全体を調査し、明らかに異常な重複を解消する」指示を、一つの操作が所有する読取・
入力・期待値の整理として実装する。保存形式・ID・原本・画質・対応範囲は変更しない。
本節は独立した設計レビューと実測・故障試験を接続条件とする。調査・採否・結果はtodoへ集約する。

### 11.1. 選択したZIPの判定と具体的な内容検査

- 種別の判定で得た`PackageArchive`から、同じ選択のWorkspace／Clean／Contributionの具体的検査を
  行えるようにする。既存Backup／Reviewと同様、検査済みnative snapshotのcontrolを再確認し、
  metadata・summary・closure・base・capabilityなどの目的別検査は省略しない。
- UIの選択、Hostの受取操作、Receiverの準備で、同じ入力を判定のためだけに全量走査し直さない。
  既存のFile/Blob選択所有期間と取消・再選択の失効を保持し、別ファイルや別操作へ証拠を移さない。
  外部入力のcheckedフラグや、変更可能なcallerのmanifestを検証能力として受け取らない。
- 書込後のspool全量照合、独立したcold open／staging／初期化／公開／復旧は新しく検査する。

### 11.2. 一覧のための探索と共有元の検査

- 一つの出力／受信一覧読取は、各namespaceの全path・サイズ・合計予算を一度検査し、各項目の
  stateと開始済みinputを一度読む。kind間ID衝突も全件で確認し、終端control・artifact・baseの
  完全性を同じ項目内で重ねて読まない。公開`state/open`・command・retryは従来のfresh経路を保つ。
  privateな列挙／open処理と操作内callbackを使い、publicなskip-validation引数を追加しない。
  未知path・欠損・過大file・壊れたindexは従来どおり拒否／repairとし、終了監査前に一覧を採用しない。
  共通の`projectPackage/jobDiscovery`は、class内部のdiscover/load closureだけを受ける。公開する
  portは不変なID列と期限付き`read(id)`であり、各Job classのprivate state/openへだけ接続する。
  全namespaceと衝突を確認してからrow consumerを開始し、期限外／未完了読取は拒否・回収する。
  FS・Jobを画面へ渡さず、core/platform/viewerからUIを参照しない。
- catalogueは同じProject行のReview親を先に検査し、その完了childだけを既存Receiverの
  `completedReviewChildren`へ渡す。childのbacklink再検査と既定のstrict経路を保持する。
- Review状態一覧では、同じ所有読取内のJournalを一度だけ読み、private publication照合でも使う。
  parent／childの全byte・marker照合と終了監査を保持し、完了通知は監査成功後に限る。
  standalone publication照合や次の一覧では新しく読む。
- 共有元一覧で、各行を選ぶたびに表全体を再読しない。同じ操作内で表・観測・sourceを検査し、
  行ごとの完全性と素材の存在確認を行って、表示用の選択肢だけを返す。commandの選択はfreshなまま。
- localな共有元のmanifest／metadataを検査して捨て、同じ読取でもう一度開く処理を集約する。
  local観測には必ずlocalの実bytesを要求し、同一digestの復元済みevidenceで代用しない。
  全sourceの合計予算と完全性を保ち、全metadataの常駐cacheは作らない。
- 同じ出力一覧のBackupでは、全namespace探索後のprivate openで照合済みのdescriptionから
  固定inventoryを得る。同じFS・limits・proofの現在の共有元表は一度検査し、各Backupの固定表が
  含まれるか・inventoryの一致・各実素材の存在をそれぞれ確認する。外部job／checked値は受け取らず、
  期限付き読取の中だけで使う。失敗した表の結果は再利用しない。standalone保護照合・download・
  commandは新しくsource／inventoryを照合する。
- 共有元manifestをまとめて読むときも、同じ復元観測とlocal参照表・local受信観測を一度調べ、
  各参照の実bytesとhashを確認する。local消失を同digestの復元copyで隠さず、次のpublic読取では
  全観測を新しく取得する。全metadata常駐cacheは作らない。

### 11.3. 同じ復元open内の入力とabsence照合

- `BackupRestoreJob.open`が新しく全量検査した入力を、そのopen内の自身のabsence照合にも使う。
  privateなjob ID・prepared全体・archive SHA／長さ・proof／headsへ結び付け、他のjobや変更された
  descriptorには使わない。元DB不在・root path・他job・control・bindingの独立した確認は維持する。
  保持するBlobも、その正確な検査済み`sourceSnapshot()`を使う。
- 最初の全量検査の完了前の改変・欠損は拒否する。完了後に元パスが変わった場合は、同じopenでは
  正確な検査済みsnapshotまたは読取失敗となり、次の独立open／stagingで実パスを新しく検査する。
- この読取だけの再利用を、persist・次のopen・openStaging・初期化・Selectionへ持ち越さない。
  同長改変・欠損・別jobの入力・途中control変更・終了時監査を試験する。
- post-write照合→Start/index書込→public openの反復は別の書込境界として維持する。
  そのwarm例外は今回接続しない。中断復旧や保存後照合を同一操作という理由で統合しない。

### 11.4. 同じprivate入力から作る期待値と起動の振分け

- 出力Jobのprivateな所有bytesから算出するmanifest／receipt期待値は、Job内で一度計算できる。
  public manifestは独立copyを返し、全physical input・receiptのfresh照合を保持する。
  Backupの検査済みcaptureが同一bytes／proof／heads／limitsを所有する場合は、準備中だけそのsourceを
  再利用できる。特にcapture自身の`packageSourceLimits`との一致を要求し、厳しいlimitsへの変更は
  再検査または拒否する。公開proof・返却bytesの変更を混入させない。所有が証明できない場合は従来の
  再構築を保持する。cold openは実保存bytesから再構築する。一般的なDoc／body cacheは追加しない。
- 通常Hostの二度目のfirst-backup振分けはgeneration resolverの既存拒否へ集約できる。
  UI Entryの専用復旧導線と、resolverのDB列挙／open前の拒否を保つ。作成・direct Host・復元後adopt・
  generation port不在でも保存領域を先に開いたり、失敗を不存在として扱わない。

### 11.5. 表示資源の解放

同じ解放で、所有surfaceのdisposerとfallback traverseの両方を同じ資源へ実行しない。
所有disposerのないchildだけをfallbackとし、全childの除去と独立した解放試行・失敗集約を保つ。
完了した非表示化の反復は冪等にするが、初回activation前の明示false、新しい有効化／demand、
retry、解放失敗と永久disposeの契約を保つ。非表示GPU／画像の解放自体は維持する。
画面全体のrenderがcoreから同じ同期通知を受けた場合、追加の通知でファイル操作欄を描画し直さない。
core不在・入力中・再入・dispose時の更新と通知先は保持する。
閲覧用シーンでは、画像の準備に伴う3Dの休止・再開の通知が画面全体を押し下げ、
画像の可視判定と資源準備を循環させない。状態と再試行は同じ3D表示内の限定領域に置く。
空の表示枠は隠し、状態の読み上げ・再試行・小画面での到達性と資源解放を維持する。
01iのSafari予算、描画品質、renderer方式、採用gateは変更せず、表示軽量化の再開とは扱わない。

受入れ：既存のsmall package／tamper／absence／spool／source-loss試験を再利用し、複数履歴で
namespace走査が行数分に増えないこと、次の操作では改変を検出すること、行／manifestの外部変更が
内部期待値へ混入しないこと、同一解放が一度であることを確認する。Ki-84・共有履歴のある入力・
大きなGSの実操作を測り、PC／touch・cold offline・保存／復旧・独立最終レビューと必要な全体検証で判断する。

§§11.1–11.5の限定実装・独立レビュー・Windows自動検証は完了。具体的な経路・比較条件・
実行結果・未確認の実機条件は[todo](../../tasks/todo.md)に集約する。Capture sourceの再利用は
接続していない。通常公開・実機iPhone・技術全体の採用を意味しない。

### 11.6. 出力前の純粋な容量確認を一まとまりにする

通常世代のpure bulk readerは仕様06「Bounded read-operation audits（PO承認2026-09-20）」の
承認範囲であり、後続の列挙はInitial consumersである。今回の最終計測ではWorkspaceの
容量確認だけでも84／396回の復元管理file openが発生し、同じ構造がContribution／Clean／Reviewに
残っていた。既存Backupと同じ方式へそろえる。これは書込fenceやstagingの限定consumerを広げない。

- 対象は各Jobのpersist／generateが既に呼ぶ、package namespaceのpath数・各fileのsize・
  合計量を調べる純粋な事前確認だけ。書込・readback・receipt・公開・復旧を囲まない。
- 内部helper `projectPackage/outputSpace` は型のProjectWorkspaceFS、既存withMetadataRead、
  fail、package limitsだけへ依存する。各Jobが従来どおり導くprefixと追加bytesを渡し、helperは
  一度のreadonly callback内で同じ順序の一覧・各size確認・既存のheadroom／上限判定を行う。
  書込権限・FS・stream・snapshotを返さず、終了監査に成功したvoidだけを受け取る。
- Backupも同じhelperへ寄せるが、現在のreadonly境界と判定は変えない。新しい上限、
  source／manifest cache、公開skip引数は設けない。core/platform/viewerからUIへ依存しない。
- callback終了後に従来のraw FSで書込みへ進み、その直前・直後・各stream pull・close・
  保存後の全量照合を独立して行う。容量確認中の選択／管理情報変更は終了監査で拒否し、
  失敗・権限喪失・欠損・不正size・過量では後続の書込へ進まない。
- staging consumerを指定しない。既存bindingがreadonly集約を許さない場合は現在と同じ
  strict FSで走査する。通常の容量確認を理由にstagingの許可一覧を増やさない。
- 既存の容量判定・書込後照合・中断復旧試験を再利用する。helperでは実bodyを消費せず、
  借用reader利用、終了成功前の非採用、終了失敗、既存size／件数／合計の拒否とstagingの
  strict fallbackを確認する。代表的な保存・共有の実ファイル経路と履歴増加時の計測、
  final checkpoint／独立差分レビューを接続条件とする。回数だけから速度保証を作らない。

§11.6の限定実装・独立設計／差分レビューとWindows自動検証は完了。既存Backupの読取境界を
維持し、他4経路の容量確認だけを同じ方式にした。細かな実行条件・比較値と大容量の追加診断は
todoへ集約し、書込fenceの変更や実機合格へ読み替えない。

### 11.7. 出力開始時の隣接した履歴照会

5種類の出力のgenerateで、完成済み判定と未完了／取消判定が連続して同じstepsを読む。
最初の照会位置で取得した結果を、この二つの分岐だけで使う。二つの間に書込みや別の処理を
挟まず、操作をまたいで保持しない。Backupのinputs-before、Clean／Reviewの保存元検査と
captureの順序は保つ。完成済み分岐のpublic artifact検査、append前後、保存後の全量照合と
中断復旧は独立して新しく読む。同段階の重複除去として独立設計レビュー済み。

空履歴からの生成、取消済み／部分出力の拒否、完成済み再試行、改変拒否と実ファイルの
往復を既存試験で確認する。小さい重複の除去であり、これ単独の速度改善は保証しない。

### 11.8. 手動出力の小さい書込ブロックを既存予算内でまとめる

**EVALUATED — NOT ADOPTED。** 下記1.5MiB案は既存予算内だが、初回の通常Ki-84比較は
中央値23.137→22.807秒で範囲が重なり、単独の効果を立証できなかった。追加3MiBを
保持する根拠としては不十分とし、生成側は従来1MiB／6MiBへ戻す。試験と診断を保持する。
以下は評価時の案であり、現在の生成側の契約ではない。

Ki-84の現行b4c1521診断では、手動出力26.446秒のうちstream-closeが7.950秒。
通常の操作時間は診断なしで別に比較する。入力の検査・chunk数・SHAを数えた後の小さい
ZIP出力だけ、所有する1.5MiBブロックへまとめる。既存1MiB以上のvendor chunkは、
先行するpartialを流してから従来どおりそのまま渡す。identity bridgeやhash実装は変えない。

既存01e§2.2の保守的な53.75MiBと、集約・queue・copy用の6×1.5MiBを合わせても
62.75MiBで、既存64MiB I/O枠内。原本の同時保持量・受入容量や新しい実機保証は追加しない。
各出力chunkの前後、write/close、独立した実ファイル全量照合、publication、中断復旧は保つ。
独立設計レビュー済みの内部partition変更として、関連する01e／06の内部値も揃える。

同じ入力の診断なし3回ずつの実時間と、保存ファイル・再開を採用条件にする。既存の
exact/tail/mixed/backpressureと取消／書込／close失敗試験を使い、1MiBのpassthrough境界と
1.5MiBの集約境界、後続書込後も保持したsink bytesが一致することを確認する。
効果がなければ従来partitionへ戻し、回数だけを高速化の根拠にしない。

### 11.9. 同じCRC-32を8byteずつ計算する

現行b4c1521の50万点GSコピーCPU診断では、ZIPのCRC計算の自己CPUを約11.4秒観測した。
これは約202.8秒の診断走行内の値で、通常操作の短縮量ではない。CRCのpolynomial、初期値、
反転、全入力byteと順序は変えず、既存のbyte tableから導いた8つの固定tableで同じ計算を行う。
非整列／非ゼロoffsetのUint8Arrayもbyte参照から扱い、端数0〜7byteは従来のbyte処理を使う。
8tableは一つのUint32Arrayに連続配置し、offset + (masked byte)で読む。多重array参照は
隔離した専用Chromium16MiB評価で従来byte処理より遅かったため採用せず、flat配置だけを評価する。
追加tableは7,168byte。入力chunk数・予算・abort・SHA・ZIP構造・書込後照合・復旧は変えない。
独立した数式／安全性レビュー済みの内部計算変更で、新しい依存や検査済み結果のcacheは作らない。

独立したNode zlib、標準vector、空入力、全byte値、7/8/9および複数blockの境界、分割・非ゼロ
offset、途中digest後の継続を比較する。既存のZIP実ファイルとCRC／SHA改変拒否も確認する。
同じKi-84・50万点GSの診断なし実操作3回ずつで効果・資源を確認し、保存・再開まで通った
場合だけ採用する。計算結果・故障の拒否や検査回数を弱める変更ではない。

## 本文編集の保存タイミング再検討（2026-11-13・設計案）

対象は復元済みPC候補でタイトルと本文だけを編集する操作。第一候補の限定評価と、
効果・安全性を実測で確認できた場合の接続は2026-11-13にPO承認。第二候補および
単一DB方式は未採用。成功通知を先送り／先取りするUI変更はこの承認に含まない。

Ki-84の交互計測で、新版の本文適用3回はそれぞれ復元管理領域を89回列挙し、ファイルを
623・623・624回開いた。同じ区間の書き込みは各回とも変更バイナリ1回、管理用テキスト4回、
DBへの保存1回。モデル・写真を書き戻すストリームは0回だった。回数は1回復元した実データの
値で、すべてのプロジェクトに共通する定数ではない。

| 利用者の操作 | 必要な保存と画面の反応 |
| --- | --- |
| 文章を入力、日本語を変換、検索、カメラを動かす | 入力・表示をその場で更新する。未適用の文章は現在の画面の下書きで、強制終了すると失われる。 |
| 本文とタイトルを「変更を適用」 | 変わった項目を一つの変更として端末内で確定する。実際の変更がなければ保存処理を始めない。完了表示は強制終了しても同じ内容に戻れる時点に限る。 |
| 写真を添付、ピン位置や開始視点を確定 | 写真は明示的な追加時に原本を登録し、その後は参照を使う。位置・視点は確定した結果を記録する。本文と写真を同時に適用し、写真だけ失敗した場合は、確定した本文を保って写真を再試行できる。 |
| ファイルに保存・共有 | その時点の確定済み状態と対象原本から持ち出すファイルを生成し、照合する。通常の編集からZIP生成を起動しない。 |

**評価の第一候補。** 本文だけの確定を既存の編集ロック下の1操作として扱う。
操作開始、DBへの確定直前、他の画面に見える状態へ公開する直前、公開結果を読み戻して
成功を返す時点に、対象プロジェクト・復元状態の新しい確認を置く。四つは評価する境界であり、
必要な回数の保証ではない。同じ段階の細かな読み書きは操作専用の保存先に限る。
各書込みの権限、変更履歴・書いた本文の読み戻し、復旧時の厳密な検査はそれぞれ維持する。
別タブや古い操作からこの一時的な権限を使えないこと、操作が失敗したときは以後の書込みと
成功通知を止めることを検証する。段階の途中で復元情報が別内容に差し替わると次の境界で検出する。
途中で元に戻る改変を常に検出する保証はできない。既存の仕様06の書込み前後の契約を変更するため、
効果と安全性の両方を確認できた範囲だけ製品へ接続する。

比較対象として、モデル・写真を伴わない本文変更に限り、本文の変更データ・元の版・
新しい確定位置を同じ端末DBの1取引で保存する方式もある。途中終了で三つとも入るか、
いずれも入らないことをDB側で担保できれば、本文1件にファイルをまたぐ確定処理を
適用する必要が減る。ただし現行の再開・受信・書き出しは、既存の履歴の確定記録を読む。
別の正本を増やしたり、後から失敗しうる二重書込みで同期したりする設計では採用しない。
履歴・既存バックアップ・共有時の識別が一意に保てること、同じ操作IDでやり直しても
一度しか反映されないことが実証できる場合だけ、保存設計の変更案として比較する。

判断には同じKi-84で本文の入力・適用・再開を比較し、確認の回数、開いたファイル数、
操作を続けられるまでの秒数を別々に使う。通常の適用、無変更、IME取消、2タブ間の競合、
保存権限の失効、各段階での強制終了と再開、故意の差し替え、直後の保存・共有で見える本文を調べる。
適用成功を表示した後は必ず新本文へ戻せること、回復できた変更が正確に1回だけ反映されることを
必要条件にする。現行では準備開始の記録だけが書かれ、変更データ一式の準備確定前に
ブラウザを強制終了すると、再開先で通常編集に自動復帰できない場合がある
（`incomplete-staging-repair`）。この段階の入力を復元できたことにしない。
検証では前の確定済み本文の保全と編集再開の可否を分け、復旧処理を勝手に進めない。
この窓もなくすには、準備データと準備完了を一つの永続化処理にする等の追加設計が必要になる。

**待ち時間が残る場合の第二候補。** 「いつデータを守るか」と「いつ次の操作を始められるか」を
分ける。既存の復旧記録に今回の変更と元の版を書き、読み戻せた時点で、閲覧や次の本文入力を
再開できるか評価する。状態表示は「端末に保存中」とし、確定済み本文との区別が必要な検索や
プレビューにはその旨を示す。未完了のあいだ、次の変更の確定・共有・ファイル出力・外部からの
取り込みは先行させない。完了前に終了しても同じ編集を一度だけ復旧できることを強制終了で実証する。
表示が先に変わるだけの高速化を避けるため、次の入力開始と実際の保存完了を別々に計測する。
この案で新たに入力した未適用の文章は通常の画面内下書きと同じ扱いになる。

別のUI方針として、本文は「次の記録」へ進むときに自動で確定することも考えられる。
通常の写真確認・スクロール・入力欄からのフォーカス移動は、記録の完了意図を示さない。
特に一つの記録を複数シーンで共用している場合は、移動だけで他シーンの本文まで更新される。
まず明示的な確定と取消を保ち、速度改善とは別に、この操作の意味を変える場合だけ判断する。

「ファイルに保存」まで複数の記録変更をすべてメモリに置く方法では、アプリの終了で最後の
ファイル出力以降の作業を失う。全記録をまとめて保存したい場合も、確定操作を小さい端末内の
変更として先に残し、外部ファイルの生成だけを明示操作にまとめる方を優先する。

今回の計測では、キー入力ごとの保存や写真の再書込みは見つからなかった。一定秒ごとに
全変更を保存するタイマーや、終了時にまとめて保存する方法を先に追加しても、
今の適用時の重複は解消しない。強制終了前の未確定の文章まで引き継ぐ要件が加わった場合は、
端末内の下書きを別に評価する。誤って共有・自動確定したり、別タブの新しい本文を上書きしたり
しないことを条件にする。

### 本文の書き込み前の確認をまとめる

復元完了後の同じ編集権限でタイトル・本文だけを変更する場合、編集用コピーの未完了処理、
現行の履歴と保存先、変更予定の内容を一つの読み取り区間で検査する。モデル・写真の
検査記録はその区間内の保存先から読み、原本が存在することは従来どおり別に確認する。
区間の終了前に検査結果を採用しない。編集権限、保存先と復元の完了状態を改めて確認してから
準備中の変更を保持し、最初の書き込みに進む。確認に失敗した準備は破棄する。
無変更なら書き込みを行わない。保存の途中で終了した場合と成功後の読み戻しには既存の検査を使う。
別の操作や写真表示にはこの区間を貸さない。適用前や最初の書き込み前の強制終了では、
前回の確定済み本文を保ち、入力中の文章は失われることがある。

同じKi-84の実画面で、適用から最初の書き込みまでの確認回数と待ち時間、
適用完了までの時間を測る。準備中の管理情報差し替え、無変更、古い版、原本や検査記録の
欠損、準備後の強制終了、出力したファイルと再開後の本文を確かめる。

同じ本文編集の書き込み前に、現在の状態と編集予定の状態の両方を検査する。
同じ検査規則・対象・条件の検査記録、および同一の完全な原本参照は、
その編集の準備中に一度ずつ確かめればよい。検査記録と原本の存在は別々に確認する。
異なる条件、欠損、検査失敗を成功として再利用しない。原本や記録が確認後に
差し替わった場合、次の独立した検査で判明する。書き込み開始前に一時的な
結果を使い終え、書き込み後の全照合・再試行・中断復旧は新しく読み取る。
検査記録・原本の管理記録は、開いた一つのファイルからサイズと内容を照合する。
復元元の変更履歴と添付一覧も、同じ準備区間の復元検査で確認済みの値を使い、
今の文書に各変更が同じバイト列で含まれることと必要な読取機能を照合する。

### 確定した本文を表示するまでの照合

復元済みプロジェクトの同じ編集権限で、タイトル・本文を1件確定する場合に適用する。
書き込んだ文書を開き直し、全変更の原本との一致と表示に必要な内容を検査する。
確定記録を書いた後は、保存先、過去に確認した確定記録との連続性、今回の変更原本、
文書の現在の版と追加された変更、復元元との対応記録、未完了処理の有無を新しく照合する。
最初の書き込み直前にも、そこで読んだ履歴が準備時の確定記録と一致することを確認する。権限終了時の
確認に通った場合だけ、直前に検査した本文を表示し、今回の変更を確定済みに加える。
この間に別の写真や過去の変更原本が外部から失われた場合は、次の全検査で検出する。
再開、再試行、外部保存と復旧は従来の検査を行う。今回の変更・確定記録の差し替え、
完了表示の直後の強制終了、再開後の本文・変更件数と原本、Ki-84での操作時間を検証する。

### 本文を約1秒で確定するための評価

目標は「変更を適用」を押してから、端末へ確定したことが画面で分かるまでの約1秒。
同じKi-84・同じPCで新旧各3回、実際のクリックから完了文の表示後の描画までを
ブラウザ内で測る。保存操作を自動化した側の経過時間も別に記録する。

現契約内では、1回の文書検査で同じ親レコードと編集者情報を繰り返し取得する処理、
元バイト列が同順で一致するときの変更識別子の再計算、同じ画面更新中のキャプション一覧の
再構築を減らす。保存前には結合した文書自体を検査し、保存後には保存先を開き直す。
変更の欠損、余分な変更、順序が異なる履歴、編集者名、一覧・詳細の同期を検証する。

**PO承認 2026-11-14。** 厳密な検査に通ったプロジェクトを開いたまま、
同じ編集権限でタイトル・本文だけを直す間は、確認対象を文章とその履歴に限定する。
今回の編集の対象・元の版・保存先を照合し、書いた本文と確定記録を読み戻す。編集権限や
保存先の変更、未完了処理、編集対象項目の競合、競合の解消、写真の追加・削除ではこの経路を使わない。再開、外部保存、
共有と中断復旧では原本と過去の復元資料を従来どおり検査する。
完了表示の時点で別の写真や古い復元資料が既に失われていた場合、本文は確定できても、
次の全検査で再開・書き出しが止まり、失われた資料の復元が必要になる場合がある。
同一セッションが確認した確定履歴、現在の版、復元先を照合する。変更の実バイトが対象の本文・
タイトルだけを変えることを確認し、素材・条件・順序が全て一致する検査結果を使って
新しい版の表示を組み立てる。保存前後に実際の文書の版と変更バイトを照合する。
検証済みの元文書と新文書がある場合、各照合では保存先を開き、未解決の依存の有無、現在の版、
全変更の元バイトを比較する。同時編集で列挙順だけが違う履歴も照合する。今回の変更は復旧用に
書いた実バイトを読み、その1件を適用した後、保存した文書をもう一度開いて同じ全量比較を行う。
この一致が取れた文書について、各照合で表示や素材の検査を組み立て直す必要はない。
中断した処理の再試行では新たに全検査する。変更対象の取り違えの拒否、確定直後の強制終了、
原本欠損を検出する次の全検査、編集・書き出し・再開までの実測を接続条件にする。


### 11.10. One Journal observation inside one strict outputReady

Status: technical refinement under the existing same-operation readonly direction;
independent design review before code. Not yet qualified. No new PO policy, save
format, source capture reuse or write/recovery exception is introduced.

The06h connection adds direct-copy slot discovery. In a Project without legacy
copy jobs, one outputReady currently reads the same full Journal for direct-job
admission, candidate reading and receive discovery. Use the EXISTING receive-job
discovery callback's fresh validated entries for these internal strict readers,
inside the SAME OutputIntegrityRead and outer metadata-read callback only.

- Move strict slot admission, readCandidate and terminal-row checks inside that
  existing callback. Discover all physical/index AND Journal-backed direct jobs;
  preserve foreign namespace collision and orphan detection before returning ready.
- The observation is output-only and paired with the exact live integrity owner.
  Never use the text-only slot branch. Keep full descriptor, recipe, actual
  metadata/original bytes, parts and initial publication validation. The direct
  published validator uses ids with these observed entries, private openKnown and
  unchanged exact-parts validation, without public open recursively reading a new
  Journal. Public open, standalone states, retry and recovery remain fresh.
- Keep legacy readers unchanged. No observation is used in a separate outputReady,
  source capture, write, close/readback, publication or recovery. Ports/inspection
  ownership and closing audits remain; adopt only after all callbacks close.
- Supplied observations require the matching live OutputIntegrityRead before and
  after awaited work. Readonly values are not an independent capability or a
  checked flag. Default/internal callers without an observation still read fresh.

Acceptance: one fresh Journal observation per public previewCleanOutput for a
normal and completed direct-copy Project; another call reads again. Verify missing
original, directory+index loss with orphan Journal, foreign-ID collision, changed
Journal, closing refusal and expired owner; output must never call the text-only
slot method. Reuse actual save/restore/cold and phase failure tests. Compare the
same Ki-84 and500k SH4 cohorts without diagnostics before final adoption; no speed
claim is derived from the reduced call count alone.


## 12. Original-generation title/body transaction connection

Status: implementation refinement of the PO-approved2026-11-14 same-Session
text-only policy and06h. Independently review this exact binding before code;
qualification/measurements belong in todo. This does not create another save mode,
background saving, dependency, cache, public format or durability promise.

Fresh Projects and direct Review copies use the original generation. The existing
text transaction was connected only to selected restored generations, so a tiny
Apply could re-open the complete unchanged Review three times. That route mismatch
is a code observation, not an elapsed-time measurement.

- Add one explicit original-text writable audit binding to openWorkspaceGeneration.
  It is legal only for generationId:null, audited ordinary reads, an existing
  original assertWritable fence, no named assertSelectedWritable and no staging
  owner. Keep the named-generation guard unchanged. allowCreate:true may register
  the port; registration itself grants no initialization/import or ready authority.
- Only an ordinary Host binds it. Catalog, readonly preparers and restore staging
  do not. Both fresh creation and original reopen use a fresh STRICT root-controls
  read at preparation, each existing text phase boundary and closing audit. Reject
  selected/tail replacement, pending restoration and any first-backup-only record.
  Do not enable ordinary-selected/single-open mode for an original root. The
  BackupRestoreJob ordinary flag continues to mean a checked selected generation.
  Strengthen the existing original assertWritable predicate to this same strict
  condition; retain selection→writability→selection at the outer lease and public
  I/O boundaries. Original text preparation also runs its audit at entry/exit,
  including no-change commands. Do not batch or replace the generic write fence.
- Session chooses the text transaction only for title/body-only commands after a
  verified ready read, loaded acknowledgments, an admitted publication chain and
  no retained transaction. The live Journal and current text document must still
  match before the first write. Scope token, conflicts, lease, phase paths and
  exact one-document writer remain independent checks; readiness alone is no proof.
- Reuse the existing Journal/repository/publication/readback implementation. Read
  actual new parts and the saved document back, compare exact originals/heads and
  close the root-backed audit before completion. Lost ownership/selection or a
  pending restoration rejects adoption. Ports expire on completion/disposal.
- Other edits, media changes, creation/import commands, cold open and interrupted
  retry retain their strict paths. Unchanged original/recipe/initial metadata may
  be checked at the next strict open/recovery/output under the already approved
  text policy. Nothing acknowledged is recreated from a live source on recovery.

Acceptance: original fresh and Review-copy text edits, exact file output and cold
reopen; malformed/tampered Journal/current document; pending restoration, retired
selection and ownership loss; failures and forced termination at existing phases,
exactly-once recovery and preserved prior text/photos/models. Reuse existing port
lifetime and crash tests; add small original-root cases rather than another fault
framework. Measure Ki-84 and500k SH4 normal same-input3+3, including Apply-to-visible
completion. The existing approx1s goal is not a new numeric guarantee. Adopt only
with effect/no regression and final independent review and automated checks.

### 12.1. Original-root combined write fence (2026-12-06, Candidate 1-A)

Keep the generic `assertWritable` binding (`check -> assertWritable -> check`) unchanged.
Add an explicit `assertOriginalWritable` combined write-fence binding on
`openWorkspaceGeneration` for original-root (`generationId === null`,
`auditReadOperations === true`, no `stagingReadOwner`, no `assertWritable`, no
`assertSelectedWritable`; valid for both `allowCreate: false` and `allowCreate: true`,
and accepted as the original write fence for `assertOriginalTextWritable`).

Both original-root callers (`BackupRestoreJob.openSelected` when `generationId === null`,
and `openValidationGeneration` when `create === true`) pass one fresh STRICT
`readRestoreControls(..., 'detect')` check covering selection, tail, pending recovery, and
first-backup (`prepared-2`) absence/exclusion with identical error semantics
(`create === true` preserves `'プロジェクトの作成先が変わりました。'` when `selection`
is present). Every outer `underWriteLease` entry/exit, public FS/IDB write entry/exit, and
`writeStream` chunk fence keeps a fresh root-backed audit (1 strict read per fence instead
of 3 redundant reads). No `outputReady`-crossing reuse, no `ordinary-selected`
single-open mode on original root, and no storage/package/recovery/dependency changes.

### 12.2. Cold reopen display discovery and bounded 4-worker readonly verification (2026-12-07)

Ki-84 cold reopenの実測で判明した既存契約内の重複探索と単一直列ループのみを対象に、次の4点を整理する。

1. `WorkspaceReceiver.jobs()`（[receiveWorkspace.ts](../../src/projectFiles/receiveWorkspace.ts)）の純粋な表示照会を `withMetadataRead` 1回で囲み、`ReviewEditJob.states()`・`WorkspaceSender.jobs()` と同様に開始・終了監査へ集約する。`fs`/Job 能力は外へ出さず、`session.read()` が必要な `stale` 判定は `withMetadataRead` 終了後に実行する。
2. `validationHost` 初期化（[validationHost.ts](../../src/projectScene/validationHost.ts)）の `localInitial` 判定は、復元済みの ready selected generation（`generationId !== null && last.state === 'ready' && !!last.source && !options.initial && !connection.restorePending`）では変換・初回作成跡を持たない既存前提に沿って直接 `false` とし、それ以外の経路も単一の `withMetadataRead` 内で判定する（`conversionReportAvailable()` の既存の偽／0回読取仕様を維持）。
3. `validateFrozenProtection` の blob 存在確認（[outputJobs.ts](../../src/projectPackage/outputJobs.ts)）に、`06e §5` と同一の上限 4 worker・失敗時新規ディスパッチ停止＋開始済み worker 完了待ち＋一次エラー保持（`runBoundedWorkers`）を適用する。一方 `BackupRestoreJob.verifyDestination` の `bodies` ストリーム検証（[backupRestoreJob.ts](../../src/projectPackage/backupRestoreJob.ts)）は通常構成で最大 16 MiB チャンクをコピー＋yield するため、共有 64 MiB I/O メモリ枠内で単一ストリームに保つよう従来の逐次実行を維持する。全 blob の都度 OPFS open、サイズ・SHA-256 検証、不正・欠損拒否は省略しない。
4. `inspectProjectContent`（[projectContent.ts](../../src/domain/projectContent.ts)）で `withReadonlyContent` 配下かつ weak-media なし・`media.length > 1` の純読み取り経路に限り、確定済みの request 配列から最大 4 worker で `reader.verify(request)` を並行実行し、`checks`・`issues`・`workUsed` は元の決定順で確定する。書込可能 `allowNewEvidence: true` や弱メディア維持経路は従来どおり逐次実行する。

非対象・禁止事項：探索・呼出を跨ぐ結果キャッシュ、起動時 `backupDisplayRead` 再利用、`06n` 等未承認仕様の混入、検査・復旧・ABA フェンスの短縮は行わない。受入れは `WorkspaceReceiver.jobs` のスキャン削減・closing refusal・`stale` 検出、ready 復元世代の `localInitial` 0 スキャンと原世代の検出、最大 4 worker 制限・失敗ドレイン・決定順保持をサービス試験・接続試験で確認し、効果有無の判断は固定成果物の PC/touch 比較（Ki-84＋500k SH4）で行う。

### 12.3. Restore controls, archive range reads, CAS open and remaining inspect loops (2026-12-07, Wave 2)

既存契約・保存形式・検証寿命・RAM 上限・失敗順を変更せずに、Chromium 実測の上位ボトルネックを次の 5 単位で改善する。実ブラウザ効果は固定入力の実測まで保証しない。

1. `readRestoreControls`（[restoreControls.ts](../../src/projectPackage/restoreControls.ts)）の制御 JSON 読取を最大 4 worker（`runBoundedWorkers`）で並列化し、`v2/generations/` の `fs.list` を JSON 読取と並行実行して完了待ち後にエラー・サイズ・予算・ノード／作業上限を元の決定順で確定する（pre-Start の未署名 `prepared.json` スキップ維持）。
2. `PackageArchive.inspect`（[zipArchive.ts](../../src/projectPackage/zipArchive.ts)）で EOCD・Central Directory・各 local/descriptor 境界およびすべての control エントリ（`manifest.json`・`manifest.sha256`・`protected-inventory.json`・`exchange-bases.json`・`base-evidence/*`）の物理読取はすべて `64 KiB`（`65,536` B）上限を厳守しつつ Central Directory を 64 KiB ブロックで読み、control 以外かつ `localHeader + payload + descriptor` 総量が `64 KiB`（`65,536` B）以下の小エントリだけを 1 回の native `Blob.slice` 読取へまとめる。`> 64 KiB` の非 control エントリは local header と descriptor を `<= 64 KiB` で分離して読み、payload 本体のみを承認済みの `1 MiB` block 上限で走査する。8ms `yieldTask`・block 間 timer 取消・予算・SHA-256／CRC32・nested-ZIP 検査は維持し、`archiveHash` には既読の Central Directory と EOCD を再利用する。
3. `OriginBlobStore.readStored`（[blobStore.ts](../../src/projectMetadata/blobStore.ts)）は既存の `openReadOnly` と同様に `observe(ref)` の検証済み handle をそのまま使い、同一 `open` 内の重複する receipt／object open を解消する（`readReceiptSnapshot` 等 `§7.2` 非採用案は再接続しない）。
4. `ValidationContent.verify`／`inventory`（[content.ts](../../src/projectFiles/content.ts)・[media.ts](../../src/projectFiles/media.ts)）で、`<= 4 MiB` の画像チェック（`projectImageMime` / `image/heic`）および `store.inspect` を最大 4 worker へ並列化する。3D モデル・`> 4 MiB` メディア・動画/音声 MIME は逐次検証に残し、さらに `inspectProjectMedia` 内の timed デコーダ呼び出しも直列キューで保護して偽装 MIME 入力時でも同時デコード数 `<= 1` と失敗時の解放を維持する。全 SHA-256／HEIC／動画音声／GLB／GS 検査を保持する。
5. `BackupSourceCapture.prepareManualOutput`（[backupSource.ts](../../src/projectPackage/backupSource.ts)・preflight のみ）、`WorkspaceBaseStore.displayFacts`（[workspaceBases.ts](../../src/projectPackage/workspaceBases.ts)）、`BackupOutputJob.ids`（[backupOutputJob.ts](../../src/projectPackage/backupOutputJob.ts)）、`assertOutputSpace`（[outputSpace.ts](../../src/projectPackage/outputSpace.ts)）の metadata／存在確認ループを最大 4 worker で実行し、件数・容量・エラー順を保持する。

### 12.4. GS PLY aligned inspection, direct stream digest verification, and single-pass archive body check (2026-12-08, Issue 16 s2)

Issue 16 session 2 向けに、保存形式・検証境界・暗号／容量／復旧契約を変えない次の 3 単位の内部処理を整理する。

1. `gsBlobStream`（[gsPly.ts](../../src/projectFiles/gsPly.ts)）の `Blob.slice` 上限 `65,536` B を維持したまま最大 4 スロット（`<= 256 KiB`）の先行スライス読取を行い、同時に `inspectGsPlyStream` で `parseGsHeader` 後の payload を単一の 4 バイト境界 `aligned` バッファ（`<= 65,536 + stride` バイト）上で走査して `headerBytes % 4 !== 0` の実 500k SH4 入力でも全行を `Float32Array` 直接参照で計算する。先読みキューと `signal` listener は取消・EOF・read 拒否・短い read のすべてで解放し、全スカラー有限性・境界・opacity・SH 閾値・`65,536` チャンク／EOF 契約は 1 bit も変えない。
2. `verifyStoredBlob`（[blobStream.ts](../../src/projectMetadata/blobStream.ts)）により `OriginBlobStore.open().blob()` が `Blob.prototype.slice.call` で捕捉した不変 native `Blob` の `Blob.prototype.stream` だけを中間 `ReadableStream` やチャンク複製なしの単一ループで SHA-256／長さ照合する（逐次 1 MiB `Blob.slice` 版は Chrome OPFS 先読み低下のため不採用・撤回）。汎用 `WorkspaceReadableFile.stream()` を受ける `OriginBlobStore.consume()` は従来どおり `storedBlobStream` を維持し、任意の生チャンク分割でも `maxChunkBytes` 以下へ分割した piece ごとに組込み所有コピー／正規化と SHA-256 照合を行って追加コピー幅を従来境界内へ抑えつつ、`suspect` 記録と失敗優先順位・`openReadOnly().blob()` の `maxChunkBytes` 契約を維持する。
3. `writePackageArchive`（[workspaceArchive.ts](../../src/projectPackage/workspaceArchive.ts)・[blobStore.ts](../../src/projectMetadata/blobStore.ts)）で、`openReadOnly` 呼び出し契約と有効上限（`min(CAS, caller)` の `maxBlobBytes` / `maxChunkBytes` / `maxChunks`）を `readOnlyArchiveRawStream`（`ownedBoundedBlobStream`）へ保持し、生 chunk の型・サイズ・空 read を含む回数・所有コピー（組込み `Uint8Array` への正規化）と期待長検査を分割前に実行する。その上で `workspaceInputChunks` と 1 回の `checkedBlobStream`（SHA-256・`maxChunkBytes: 65,536`・同一所有 bytes 上の nested-ZIP prefix 検査・取消後 EOF 拒否）で検証・書出しする（二重 SHA-256 と余分な `TransformStream` を除却）。外部・モック `WorkspaceReadableFile` は所有コピー付きで `file.stream()` へフォールバックする。

### 12.5. Packed GS zero-allocation validation, single-pass GS modelContent verification, and single-listing package discovery (2026-12-08, Issue 16 s3)

Issue 16 session 3 向けに、Ki-84 通常出力および 500k SH4 初回／cold カメラ待ち時間に対して既存契約・検査精度・障害優先順を変えない次の 3 単位を整理する（並列 OPFS 参照を伴う `readRestoreControls` の先行 `list` 起動および `OriginBlobStore.observe` の並列 `Promise.allSettled` は Chrome 実測で OPFS ハンドル競合により退行したため不採用・撤回）。

1. `checkGsPacked`（[gsPacked.ts](../../src/viewer/gsPacked.ts)）で、`mesh.splats` が未上書きの真正 `Splats` インスタンス（`Object.getPrototypeOf(splats) === Splats.prototype` かつ `getSplat` / `getNumSh` / `getNumSplats` の独自上書きなし）であり、かつ組込み `Uint32Array` 配列（`splatArrays[0..1]` と次数分 `extra.shBlock0..5`）を持つ場合に限り、行ごとの一時オブジェクト（`Vector3` / `Quaternion` / `Color` / SH 配列）を生成せず、packed half-float／oct10-10-12／共有指数 SH テーブルから同じ有限性・scale(`f32`含む)・opacity・SH・`gsLinear <= 65504`・8ms yield／進捗／取消契約を直接検査する（継承・上書き・モック実装は従来 `getSplat` 経路へフォールバック）。
2. `ValidationContent.modelContent`（[content.ts](../../src/projectFiles/content.ts)）が保存済み `gaussianSplat` を開く通常（`!readOnly`）および閲覧専用（`readOnly`）経路について、`OriginBlobStore.openVerifiedBlob`（[blobStore.ts](../../src/projectMetadata/blobStore.ts)）を通じて捕捉済み不変 native `Blob` の PLY 全量検査・`NativeSha256` 照合を 1 パスで実行する。`readOnly: false` では inspect の非 `BlobStoreError` 失敗時も `verifyStoredBlob` を実行して CAS 改変時に `suspect` 記録＋`mismatch` 拒否を保証し、`readOnly: true` では `ownedBoundedBlobStream`（[blobStream.ts](../../src/projectMetadata/blobStream.ts)）＋`sliceGsChunks`（[gsPly.ts](../../src/projectFiles/gsPly.ts)）により `openReadOnly` と同じ `ceiling`（`maxBlobBytes` / `maxChunkBytes` / `maxChunks`）を単一消費のまま強制し、`writer` / `suspect` 非書込と `checkedBlobStream` 照合を維持する。
3. 同一探索操作内だけで `v2/packages/` の重複ディレクトリ走査を集約し、`validateOutputProtection`（[outputJobs.ts](../../src/projectPackage/outputJobs.ts)）の保護スナップショット読取を 1 回の `withMetadataRead` で囲む（`bases` 返却先と `job.assertOwner` は実 `fs` を維持し終了監査拒否で採用しない）。`ReviewCopyInputJob.checkKinds`（[reviewCopyInput.ts](../../src/projectPackage/reviewCopyInput.ts)）の 17 名前空間ループおよび `withOutputJobDiscovery` / `readOutputJobKeys`（[outputJobs.ts](../../src/projectPackage/outputJobs.ts)・各 `*OutputJob`、`BackupOutputJob` は `backup-output/` 独立列挙を維持）・`withReceiveJobDiscovery` / `receiveJobKeys`（[receiveJobs.ts](../../src/projectPackage/receiveJobs.ts)・各 `*ReceiveJob` / `CleanInputJob`）は単一操作内のみ `v2/packages/` 列挙結果を共有し、操作横断キャッシュは設けず全 path・サイズ・予算・kind 衝突検証を維持する。

### 12.6. Register-resident unrolled SHA-256, single-pass PNG/GLB/model planning, and bounded receipt writes (2026-12-09, Issue 16 s4)

Issue 16 session 4 向けに、Ki-84 PC 初回復元および 500k SH4 GS タッチ通常出力に対して、既存の検査境界・保存形式・復旧・ABA／書込フェンス・予算上限を 1 bit も緩めずに次の内部処理を整理する（`zipArchive.ts` の `1 MiB` native 範囲・block 末尾 `setTimeout(0)` と `workspaceArchive.ts` の `1 MiB` `sinkBlockBytes` は `06:1791` / `06:1807` / `06e §9.3` / `06e §11.8` に従い不変とし、試作した変更は即時撤回済み。`ordinary-selected` の staging 適用・`06m` の receipt-write フェンス統合・`OutputIntegrityRead` の `outputReady` 横断再利用・`06n`・クロス操作キャッシュ・画像並列デコードも採用しない）。

1. **`NativeSha256` 静的展開（[sha256.ts](../../src/nativeGs/sha256.ts)）**: `NativeSha256` の API（`update` / `digestHex`）と全ヘルパ（`digestNativeBytes` / `hashOwnedBytes` / `digestNativeStream` / `hashingNativeStream`）を維持したまま、64 バイト圧縮ループ `compressBlocks(block, offset, end)` でハッシュ状態 `h0..h7` とメッセージスケジュール `w0..w15` をローカル `Int32` 変数へ保持し、`ROUND_CONSTANTS` を 64 段静的展開する（`Int32Array(64)` の毎ブロック読み書きを除去。`eval` / `new Function` / WASM / 新依存なし）。500k SH4 GS の通常出力・再検査・復元と Ki-84 の全 SHA-256 経路を検査省略なしで高速化する。
2. **単一計画内のモデル・テクスチャ重複解析除去（[png.ts](../../src/projectFiles/png.ts)・[jpeg.ts](../../src/projectFiles/jpeg.ts)・[glb.ts](../../src/projectFiles/glb.ts)・[content.ts](../../src/projectFiles/content.ts)・[modelFacts.ts](../../src/projectFiles/modelFacts.ts)）**:
   - `png.ts`: IHDR 等のチャンク CRC-32 を 8-way slice-by-8 `Uint32Array` テーブル計算へ置換し、`pngStructure` 検証済みバイト列から再検査・再スライスせずデコードだけを行う `decodeCheckedValidationPng`（`jpeg.ts` 側に `decodeCheckedValidationJpeg`）を分離する。
   - `glb.ts`: `inspectFreshValidationGlb` で入力 `Uint8Array` の複製と `validationGlbParts` 解析を 1 回に統一し、`inspectStaticMeshDocument` で `maxModelImagePixels` 検査時に検証済みの embedded PNG/JPEG 寸法をそのまま後続の逐次ブラウザデコードへ渡す（`RasterResources` の直列デコード順とサイズ／画素一致検証を維持）。
   - `content.ts` / `modelFacts.ts`: `withImportedModelInspection`（旧 `withImportedGsInspection` を互換維持のまま全宣言済み 3D モデルへ拡張）を `planRestored` と `planImported` の各 `receivedFacts` 計画作成 1 回の中だけへ接続する。`gaussianSplat`（file-backed のため形状配列を保持しない）では `(file, canonical(record))` ごとの計画内再利用を保ちつつ、非 GS モデル（`mesh` / `pointCloud`、STL/OBJ/Mesh PLY の `geometry` 配列や点群 `positions` を持つため）の再利用は**同一計画内の直近 1 エントリ（`latestNonGs`）のみ**へ厳密制限し、別モデルへ切り替わった時点・検証失敗時・計画終了時に直前の配列参照を即時解放する（非 GS 入力も `inspectReceived` と同一の `digest(bytes) === ref.digest` 照合を必ず実行し、`bytes`/`colors` は即時解放、戻り facts は所有複製で返す）。永続 `plan.stage()` における CAS 格納および保存本体・復旧時の新規検査は従来どおり独立実行する。
3. **小画像 `fact === 'media'` の 4-worker 並列確定（[modelFacts.ts](../../src/projectFiles/modelFacts.ts)）**: 共通 `receivedFacts.stage()`（復元 `planRestored` のほか受信・クリーン取込 `planImported`・シーン追加の `receivedFacts` にも作用）の `requests` のうち、全 `ref` が `<= 4 MiB` の画像（`image/png` / `image/jpeg` / `image/webp` / `image/gif` / `image/heic`）である `fact === 'media'` だけを `runBoundedWorkers(..., 4)` で実行し、3D モデル・`> 4 MiB` メディア・動画/音声は直列のまま残す。各 worker 内では同一 write lease 配下で従来の `PersistentContentVerifier.verify(true)` 全検査・strict `readRestoreControls`・`writeReceipt`／読戻しを独立実行し、最終 Journal 公開フェンス・保存復旧契約は変更しない。並列処理の途中で失敗した場合、新規投入を停止し開始済み worker をすべて待機して最初に観測したエラーを保持する（非並列時と比べ、失敗前に完了した別 receipt の集合や最初のエラー順序はスケジュールにより前後し得るが、再試行時の欠損・改変拒否や既知 evidence 拒否は不変）。なお実測上の `model-stage` 短縮（16.74s → 13.49s）は `NativeSha256` 静的展開等を含む候補全体の測定結果であり、4-worker 単体の寄与として分離主張しない。

受入れ条件：`sha256`・`png`/`jpeg`/`glb`・`projectFiles`（非 GS 単一枠切替 `A→A→B→B→A`・失敗後再検証・終了後拒否）・`modelFacts`・`projectPackage`（`stage` 障害注入・ドレイン・再試行）・既存復旧/acknowledged evidence 拒否試験、`npm run typecheck`・`tests/sceneCore.test.ts`・関連 Vitest 群・`npm run build:desktop` を通過し、固定 `3f702d8`（`.artifacts/collab/issue-16/s3/final-candidate-dist`）と同一入力の専用 Chromium（PC・touch）で退行なき実時間改善を確認する。

### 12.7. 検査内の同値計算・文字列解析の重複削減（2026-12-09 評価）

12.5 の packed 検査については、同じ行の同じ RGB 値に対する純粋な `gsLinear` 計算を各1回へまとめて評価する。有限性と65504上限は同じ値に適用し、全係数・境界判定・8ms yield・進捗・取消・資源寿命は変えない。既存SH0〜4／異常値／取消試験と、同じ50万点入力のPC・touch実操作で効果を判断する。初回表示全体の改善は実測完了まで未確認とする。

同じ評価で `inspectGsPlyStream` の組込みFloat32参照経路では、SH係数の有限性と色の境界を同じ係数読取で調べる。DC3値を含む残り全17値の有限性、全SH係数、演算の加算順、SHA-256、原本・境界・描画可否、取消と資源解放は維持する。不正入力は従来と同じ検査エラーで終了し、途中の描画可否を公開しない。DataView経路は維持し、既存の全scalar異常値・次数・unaligned・中断試験で確認する。

Ki-84の履歴検査では、JSON文字列として始まるatomic scalarだけを標準`JSON.parse`で一度解釈する評価を行う。文字列にはobject memberがないため、この場合の重複キー走査を省く。object／arrayや他の入力は従来の重複キー拒否parserを通す。型・byte長の事前条件、deepfreeze、Unicode・node／depth／文字数、canonical全文一致、全操作の課金・履歴・live候補照合を維持する。末尾トークン、不正escape、unpaired surrogate、非canonical表記、重複キーは引き続き拒否する。検査結果のcache・I/O再利用・検査時点変更は加えず、保存・再開のPC／touch実測で採否を判断する。

評価結果：Ki-84の文字列専用解析はtouch書き出しの安定した短縮を確認できず、撤回した。標準経路を分岐させる変更は残さない。GSはPC／touch各3組でファイル選択から「閲覧中」表示までの時間が短縮し、上記の係数読取・RGB純計算の整理だけを限定した内部変更として残した。この区間は純粋なGS検査時間ではない。実カメラ操作までの中央値は両環境とも約0.04〜0.05秒の差であり、大きな体感改善やばらつき解消とは扱わない。JSON案撤回は履歴を持たない初回Review表示経路に影響せず、撤回後のPC／touchで編集コピー・保存・再開を再確認した。最終ソースで全体回帰・必要な全build・中断復旧・完全終了後のオフライン・HEIC隔離の自動検証と独立レビューを完了。物理iPhoneのメモリ・性能、通常公開や新しい技術採用の合格とはしない。

### 12.8. バックアップ素材を開く待ち時間の短縮（2026-12-14）

`writePackageArchive` で `purpose === 'backup'` の場合、素材を開いてサイズを調べる処理だけを最大4件ずつ並行する。
新規生成と、中断したバックアップを固定済みの入力から再生成する場合に同じ規則を使う。
作業一式・変更分・独立コピー・閲覧用ファイルは1件ずつ開く。

- 生成時に全素材を改めて開く。各組で開始した `openReadOnly` はすべて完了を待つ。参照が欠けた位置より後には新たな処理を投入しない。
- 素材の内容は従来の順番で1件ずつ読む。後続の参照取得に先に失敗した場合でも、手前の素材の異常が優先される。参照取得やサイズ確認に失敗した素材以降のストリームを開始せず、取消時は開始済みの処理を回収し、後続の組へ進まない。
- 各参照を消費時に配列から外し、成功・失敗ともにその組の残りの参照を破棄する。別の組や別の検査への再利用、素材本体の並列展開は行わない。
- 既存のZIPライブラリ、分割と作業量の上限、SHA-256・CRC-32・入れ子検査、保存先と履歴の確認、確定後の独立した全量照合、復旧条件を維持する。

受け入れでは0件、4件を超える複数組、対象外の逐次処理、サイズ不一致、参照欠損、破損、取消と失敗の順序を確認する。
PC・タッチ相当で本文編集からファイル取得・再開までを比較し、原本と履歴も照合する。
診断の `archive-body-open` は組ごとの経過時間を示す。計測区間が減っても、開く素材の件数は同じである。

### 12.9. 書き出しと初回復元で繰り返す管理情報の検査

- 復元管理情報は毎回新しく開く。厳密検査のサイズ確認と本文取得、通常操作の同じファイルからの確認、書込前後、保存後、公開、中断復旧の区切りを維持する。読取の回数を効果の指標と混同しない。
- 正規JSONとの一致を検査したUTF-8バイト列から、正規形の長さを同じ読取内で取得する。先頭BOMは正規形の長さに含めない。厳密検査の再読時も実ファイルと正規形の両方が最初に確認した長さに一致することを要求する。容量確認のためだけの再変換とSHA計算を省く。選択履歴を照合する際は、その回にファイル名を検証した参照を同じ選択記録の照合にも使う。各記録の結び付け、SHA-256照合、累積上限、異常時の拒否を維持する。
- 世代の全パスと孤児の検査は毎回行う。過去に取り消した作業と放棄した作業の照合用に複製・整列するのは、その履歴から参照された世代に限る。
- 復元先の空き容量を確認する際は、新しく開いたファイルのサイズ取得を最大4件ずつ進める。全件の結果を列挙順に確認し、開始した読取を終了してから失敗を返す。ファイル本文は読み込まない。制御情報を書き込むたびに独立して検査する。
- [仕様06e §11.2](#112-一覧のための探索と共有元の検査)と同じく、書き出し準備で受信状況を確認する1回の処理内で、作業用ファイルの一覧を一度だけ取得する。実際に取得した不変の一覧を同じ読取の所有者と派生した読取だけで参照し、確認を終えたら破棄する。呼出元から任意の一覧は受け付けない。単独確認・再試行・後続の処理では新しく列挙する。各ファイル、親子関係、種別間の重複、未完了の処理、上限は同じ順序で検査する。

確認項目はBOM・サイズの変化・履歴と選択の改変・孤児・権限喪失・中断復旧・保存後の照合とする。PCとタッチ相当で同じ入力を用い、診断を外した復元・本文編集・保存・再開を比較する。実時間で効果を確認した範囲だけ採用する。

### 12.10. 復元した素材の最終確認

- 復元計画の `stage()` でモデル・写真の書き込みを終えた後、保管済みの素材に対する連続した存在確認だけを最大4件ずつ進める。各素材の不審記録、検査記録、本体の有無と長さを毎回調べる。本体の展開や全量読み取りを並行させない。
- 開始した同じ組の読み取りがすべて終了してから、復元対象の順に結果を判定する。先に見つかるはずの欠損を後続の例外で隠さない。失敗時には次の組や書き込みに進まない。過去の履歴用の本体を保存するときは、その手前で必ず検査を完了させる。再試行時は保存済みの本体を改めて調べ、失われたものを補わない。
- 復元計画時の確認、受信と新規取り込み、書き込み後の全量照合、公開前検査、権限と中断復旧の条件は維持する。

複数故障の優先順位、実行数の上限、検査と書き込みの分離、再試行と欠損拒否を試験する。同じバックアップを使い、PCとタッチ相当で復元から編集、保存、完全終了後の再開までを比較する。

### 12.11. バックアップ初回復元中の内蔵画像

2026-12-16 に依頼された重複展開の削減は、復元先が空で「このファイルから再開」を確定した
1回の初期化に限る。入力計画とは別に、保存先から読み直した GLB の各 PNG・JPEG を原寸で
検査する。デコードと寸法の照合、解放まで成功したら、同じ初期化中の同じデコーダーで
画像の全バイトの SHA-256、形式、長さ、寸法が一致した場合にだけ再展開を省ける。
照合用の情報は少数に制限し、画像・モデル・ファイル・永続記録は保持しない。

各回の保存本体の読み取り、全量ハッシュ、画像構造、向き、画素予算、モデルの各検査、
Journal 前後・公開前・保存後の照合を残す。失敗時も表示準備より先に照合情報を破棄する。
再試行・中断復旧、既存データへの復元、添付、表示、再開、書き出しには持ち越さない。
同長の改変・欠損の拒否、失敗後の再検査と原寸維持を確認し、展開回数、時間と実機の結果を区別する。

## 13. 新規タグの作成と記録1件への付与

2026-11-26 PO評価承認。通常編集で検査済みの同じ保存先を所有している間、`createTag` と
未所属の記録への `setCaptionTag(included:true)` に §11 の本文と同じ確定手順を評価する。
2操作はそれぞれ独立して確定する。タグ名の入力、閲覧中の選択、記録の所属を混同しない。
解除、定義の編集・削除、競合の解決、外部入力、権限喪失、未完了処理にはこの範囲を広げない。

- 準備で選択先・履歴・現在の全文書のheadsと変更原本の全バイトを照合する。
  作成前のID不在、付与先の有効な記録・タグ、現在の所属を既存コマンドで検査する。
  追加された実変更は1件。正しい親の下の新規レコード1件と、そのレコードへの全フィールドの
  書き込みだけが、コマンドの正規化済みの値・ID・イベントと一致することを確認する。
- 変更後のグラフから表示を組み直し、すべての素材検査の対象・順序・条件が同一のときだけ
  同じSessionの検査済みの事実を使う。無関係なモデル・写真の外部消失は次の厳密な
  再開・出力・復旧で検出する場合がある。
- 書き込み前の履歴、段階ごとの保存先・権限、変更バイト、書込後の全文書と関係する
  レコード、確定記録と保存済み変更を独立して照合する。終了確認前に完了を通知しない。
  中断時は従来の厳密な再試行を使う。復元先での未完了操作の許可条件は追加しない。
- 同じKi-84、PC・タッチで作成と付与を別々に計測する。無関係な素材消失、誤った変更・所属、
  作成と付与の間の終了、保存後の改変、再試行の二重実行、閲覧・検索中の付与先を確認し、
  安全性と操作時間の短縮を確かめた場合だけ接続する。

Ki-84の同一記録で前後を交互に4回計測した。作成から所属表示までの中央値は
PC 12.84→1.60秒、タッチ相当12.28→1.62秒。付与の書き込み直前の画面強制終了、
確定記録の書き込み失敗、保存後の所属と変更原本の照合、再開・出力での欠損検出を確認した。
この結果に基づき、上記2操作に限って採用する。実機iPhoneの試験は残る。

### 13.1 連続追加での確定済みタグ履歴の読み取り評価

2026-11-26 PO評価承認。同じSessionが直前までに作成・付与し、保存後照合と所有権の
終了確認を通った取引のみを対象にする。次のタグ操作の準備と書き込み直前は、
その取引の4管理ファイルを同時に読んでよい。各ファイルの正規UTF-8表現と任意の
先頭BOMが16KiBおよび既存の予算に収まる場合に限る。この値は評価経路の選択にだけ使う。

- 1取引・最大4読取。各ファイルはサイズ確認と内容確認で別々に新しく開き、
  両方のサイズを検査してから全内容を読む。開始した読取をすべて終え、従来の
  構造・履歴・既知の内容の一致を確認してから次へ進む。検出済みの異常を再読で消さない。
- 新しい取引の書き込み、書いた文書と確定済み履歴の再照合、再開・復旧は従来どおり
  逐次で行う。対象を判断した確定履歴を引き継げない場合も逐次に戻る。ファイル形式は共通。
- 同長の改変、欠損、サイズの変化、1本の失敗中に残りの読取が継続する場合を確認する。
  同じKi-84にタグを連続追加し、順次版と比べて実時間の短縮を確認できた場合だけ採用する。

Ki-84に8件連続追加して順次版と交互に3回比較した。追加から付与完了までの24操作の
中央値はPC 1.64→1.47秒、タッチ相当1.40→1.34秒。8件目の書き込み前の履歴確認等
（作成と付与のbase・write-baseの合計）はPC 534→389ms、タッチ581→399ms。
タッチの8件目の操作全体は1.77→1.82秒で、毎回の短縮は確認していない。
上記2段階の小さな確定済み履歴に限って採用する。保存後の照合と中断復旧は引き続き逐次で行う。

### 13.2 連続するタグ操作での過去の照合結果の再利用

2026-11-26 PO承認。§13.1の並行読み取りを置き換える。同じSessionが自分で作成・付与し、
保存後の照合と保存先の終了確認まで通ったタグ取引に限って、次のタグ操作の準備、
書き込み直前、確定後の履歴確認で過去の照合結果を使う。毎回、保存先からファイル一覧を取得し、
対象の取引に4つの管理ファイルと1つの変更ファイルが揃い、余分なパスがないことを確認する。
履歴のつながり、未知の取引、別種の編集、未確定操作、保存先・権限の確認は従来どおり。

今回の取引は4つの管理ファイル、変更の全バイト、全文書と変更対象を新しく開いて照合し、
成功後にだけ次回の対象に加える。失敗や厳密な読み直しを越えて結果を引き継がない。
過去の内容が外部で改変された場合は次の厳密な再開・書き出し・復旧で検査する。
この間に新しいタグの確定が完了し、後の厳密な検査で修復が必要になる場合がある。
保存形式、原本、ユーザー操作は§13に従う。

同じKi-84で8件の作成・付与をPCとタッチ相当で比較し、管理ファイルの開き直しと完了時間を測る。
過去の改変を残したまま次のタグを付けた後の書き出しと再開、今回書いた内容の改変、
予期せぬファイルの出現、確定中の検索と中断後の再開・二重付与防止を確認する。

同じKi-84の8件目で、タグ操作中に管理ファイルを開く回数は814→118回。1件目は142→118回。
保存先の異常を並行して検出したときに成功扱いにしない最終版では、8件目の時間は
PC 1.83→1.25秒、タッチ相当1.56→1.08秒。今回書いた文書の読み戻しは作成・付与とも
20ms台で維持した。比較の内訳は[todo](../../tasks/todo.md)に記録する。
