# 素材について

このディレクトリには、ゲームが使用する画像・音楽・効果音と、それらの出所および利用条件の説明を収めています。

## 配置構成

- `canonical/` — ゲームが実行時に使用する素材です。タイトル・ロード・各場面の背景、キャラクターの立ち絵と表情差分、表情差分の背景を抜くための顔マスク、画面部品、BGM（`canonical/bgm/`）、同梱効果音（`canonical/se/`）、奏楽堂の楽器音源（`canonical/concert_hall/`）などが種別ごとのディレクトリに分かれています。サーバーはここを `/canonical/` 配下で配信します。
- `app-icons/` — デスクトップアプリケーションのアイコンです。
- `mapping/` — 素材の配置対応表です。

## 出所

- **画像素材** — OpenAI 画像生成モデルおよび Google Gemini 画像生成モデルで生成し、このゲーム向けに調整した素材です。
- **顔マスク（`canonical/character_visual_sets/*/face_masks/*.png`）** — 表情差分の画像から人物の範囲を取り出し、一部を個別に補正したグレースケール画像です。
- **BGM（`canonical/bgm/*.ogg`・全 19 曲）** — Google Lyria 3.5 で生成した素材です。
- **同梱効果音（`canonical/se/*.ogg`・全 8 音）** — MOSS-SoundEffect v2.0 で生成した素材です。なお、ダンジョン盤面の効果音や闘技会の演出など、音声ファイルを持たずブラウザの Web Audio 合成で鳴らす効果音も併用しています。
- **奏楽堂の楽器音源（`canonical/concert_hall/`）** — MIT ライセンスで公開されている第三者音源（FluidR3Mono SoundFont）です。利用条件は同ディレクトリの `canonical/concert_hall/LICENSE.txt` および `build/legal/third-party-notices/THIRD_PARTY_NOTICES.md` に従います。

## 利用条件

本リポジトリに含まれるプロジェクト独自の素材（キャラクター画像、背景画像、画面部品、タイトル・ロード画像、BGM、同梱効果音など）は、別途書面による許諾がない限り All Rights Reserved です。

個人の閲覧、手元への取得（`git clone` やリリースアーカイブの取得）、およびローカル実行（プレイ）の範囲でのみ利用できます。この範囲を超える複製配布、再配布、サブライセンス、改変物の公開、商用利用、およびコードや素材の第三者再利用は許諾していません。

第三者音源（`canonical/concert_hall/`）および第三者依存パッケージは、それぞれのライセンスに従います。全体のライセンス条件はリポジトリ直下の [LICENSE](../LICENSE) を参照してください。
