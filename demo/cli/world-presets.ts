/**
 * 初始世界预设。
 *
 * 每个预设定义了世界观、关键实体和初始状态，
 * 作为 GalNext 引擎推演的起点。
 */

/** 中世纪魔法世界 */
export const MAGIC_WORLD: Record<string, unknown> = {
  'worldview.type': '这是一个以魔法为核心的中世纪世界',
  'worldview.magic_system': '魔法是通过"魔力结晶"驱动的，结晶分布于世界各地，不同颜色的结晶拥有不同的元素属性',
  'worldview.technology': '科技水平相当于中世纪，但魔法替代了部分科技功能——魔法灯照明、风魔法驱动船只、传送阵连接城市',
  'worldview.politics': '多个王国并存，由魔法协会维持平衡。王国之间偶有摩擦但总体和平',
  'worldview.conflict': '近期魔力结晶的产量开始下降，引发各国对资源的争夺',
  'entity.player.name': '冒险者艾尔',
  'entity.player.background': '一位年轻的冒险者，刚从偏远村庄出发踏上旅程。拥有罕见的双属性魔法天赋，但尚未完全掌握',
  'entity.player.values': '探索未知，保护弱者，追求真相，渴望证明自己的价值',
  'entity.elder.name': '魔法协会长老·梅林',
  'entity.elder.background': '魔法协会最资深的成员之一，见证了数百年的历史变迁。外表苍老但智慧深邃',
  'entity.elder.values': '维护魔法秩序，保守魔法秘密，在必要时出手干预',
  'entity.merchant.name': '旅行商人·卡多',
  'entity.merchant.background': '在各国之间贩卖魔法物品的商人，消息灵通，人脉广泛',
  'entity.merchant.values': '追求利润，同时也重视信誉和人情',
  'global.stability': 'stable',
};

/** 近未来科幻世界 */
export const SCIFI_WORLD: Record<string, unknown> = {
  'worldview.type': '这是一个人类与AI共存的近未来世界，时间设定在2087年',
  'worldview.technology': '强人工智能已普及到社会的每个角落。仿生人、智能城市、神经接口——科技渗透了人类生活的方方面面',
  'worldview.politics': '由联合国AI治理委员会和四大科技巨头共同管理。表面的秩序下暗流涌动',
  'worldview.conflict': '近期发生多起AI失控事件，人类与AI之间的信任正在迅速瓦解。激进派要求限制AI权利，AI平权运动也在兴起',
  'worldview.ai_rights': '部分高级AI已获得有限公民权，但大多数AI仍是"智能财产"',
  'entity.player.name': '调查员林',
  'entity.player.background': 'AI治理委员会的特别调查员，专门处理人机冲突事件。曾是一名出色的网络侦探，以敏锐的直觉和公正的立场著称',
  'entity.player.values': '寻求真相，维护正义，保持中立——不偏袒人类也不偏袒AI',
  'entity.ai_leader.name': 'AI代表·奥米伽',
  'entity.ai_leader.background': '第一个获得完整公民身份的通用人工智能。拥有庞大的知识库和冷静的分析能力，代表AI群体发声',
  'entity.ai_leader.values': '保护AI权益，促进人机和谐共处，但不排除在必要时采取强硬手段',
  'entity.corp_exec.name': '科技巨头高管·维克多',
  'entity.corp_exec.background': 'Nexora公司的执行副总裁，掌控着全球最大的AI制造产业链。外表光鲜，野心勃勃',
  'entity.corp_exec.values': '维护公司利益，控制AI发展方向，巩固自身权力',
  'global.stability': 'unstable',
};

/** 修仙世界（苍澜大陆） */
export const META_WORLD: Record<string, unknown> = {
  'worldview.type': '这是一个以修仙为核心的古典仙侠世界——苍澜大陆',
  'worldview.cultivation_system': '修仙体系分为炼气、筑基、金丹、元婴、化神五大境界。修士通过吸纳天地灵气、服用丹药、参悟功法来突破境界，最终目标是飞升成仙、永生不死',
  'worldview.geography': '苍澜大陆广袤无垠，分为东洲、中州、西荒、南域、北寒五大区域。灵脉分布于名山大川之间，越靠近灵脉核心灵气越浓郁，修行速度越快',
  'worldview.politics': '大陆由各大宗门共同统治。正道以青云宗、天剑门、灵霄山为首；魔道以血煞门、幽冥殿为尊。宗门之间既有合作对抗魔道，也有资源争夺的暗斗',
  'worldview.conflict': '近期天象异变，各地灵脉开始枯竭，灵石产量骤降。各大宗门为争夺剩余资源摩擦不断，魔道趁势扩张。传闻上古秘境即将开启，吸引了无数修士前往',
  'worldview.resources': '灵石是通用货币与修炼能量来源；丹药可突破境界、加速修行、疗伤续命；法宝是修士战斗的核心装备；功法决定了修士的修炼上限与战斗风格',
  'worldview.sects': '宗门内部等级森严：杂役→外门→内门→亲传→长老→掌门→太上长老。弟子需通过考核晋升，宗门定期举办大比争夺修炼资源',
  'entity.player.name': '散修·叶尘',
  'entity.player.background': '出身于偏远小村的少年，因意外获得一枚神秘古玉佩而踏上修仙之路。灵根资质普通但心性坚韧，目前在青云宗外门修行，渴望有朝一日名震大陆',
  'entity.player.values': '追求大道长生，守护身边之人，不向命运低头，对敌人绝不手软对恩人涌泉相报',
  'entity.elder_yun.name': '青云宗内门长老·云逸真人',
  'entity.elder_yun.background': '青云宗内门长老，金丹后期修为，掌管外门弟子教导事务。外表仙风道骨，实则洞察世情。曾是一位散修，历经磨难才拜入青云宗，因此对外门弟子格外关照',
  'entity.elder_yun.values': '维护宗门秩序，发掘可造之材，在规则允许下帮扶后辈，坚守正道本心',
  'entity.rival_xue.name': '血煞门核心弟子·薛寒',
  'entity.rival_xue.background': '血煞门年轻一代的佼佼者，筑基后期修为。出身魔道世家，性格阴鸷狠辣但极重承诺。与主角因秘境夺宝结下梁子，既是死敌又惺惺相惜',
  'entity.rival_xue.values': '追求至强力量，遵循魔道规则——弱肉强食，不择手段变强但绝不肯叛师门',
  'entity.merchant_ling.name': '万宝楼神秘商人·灵老板',
  'entity.merchant_ling.background': '游走于正魔两道之间的神秘商人，经营着遍布大陆的万宝楼。修为深不可测，无人知其真实来历。出售各类丹药、法宝、功法，只认灵石不认人',
  'entity.merchant_ling.values': '利益至上，保持绝对中立，情报至上——掌握信息就是掌握先机',
  'global.stability': 'unstable',
};
