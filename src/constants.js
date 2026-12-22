export const PLUGIN_ID = 'st_persona_hub';
export const PLUGIN_FOLDER_NAME = 'st-persona-hub';
export const PLUGIN_DISPLAY_NAME = 'Persona Hub (User人设管家)';
export const PLUGIN_VERSION = '0.1.1';

// 柏宝箱 (ST-BaiBai-Tools) / 柏宝书 (ST-BaiBai-Book) 共享副 API 渠道协议常量
export const BAIBAI_SHARED_CHANNELS_KEY = 'baibai_api_channels';
export const BAIBAI_LEGACY_BOOK_KEY = 'baibai_book';
export const BAIBAI_SHARED_CHANNELS_EVENT = 'st-baibai-api-channels:changed';
export const BAIBAI_SHARED_SCHEMA_VERSION = 1;

// 插件内部响应式状态通知事件（用于 0 刷新切换角色/聊天时同步所有面板与角标）
export const PHUB_STATE_CHANGED_EVENT = 'st-persona-hub:state-changed';

export const DEFAULT_USER_YAML_TEMPLATE = `char_name:
  Chinese name: 
  Nickname: 
  age: 
  gender: 
  height: 
  identity:
    - 
  background_story:
    童年(0-12岁):
    少年(13-18岁):
    青年(19-35岁):
    中年(35-至今):
    现状:
  
  social_status: 
    - 

  appearance:
    hair: 
    eyes: 
    skin:
    face_style: 
    build: 
      - 
  attire:
    business_formal:
    business_casual:
    casual_wear:
    home_wear:

  personality:
    core_traits: 
      - : ""
    romantic_traits: 
      - : ""
       

  lifestyle_behaviors:
    - 
    - 
  
  work_behaviors:
    - 
  
  emotional_behaviors:
    angry:
    happy: 

  goals:
    - 
  
  weakness:
    - 

  likes:
    - 

  dislikes:
    - 
  
  skills:
    - 工作: ["",""]
    - 生活: ["",""]
    - 爱好: ["",""]

  NSFW_information:
    Sex_related traits:
      experiences: 
      sexual_orientation: 
      sexual_role: 
      sexual_habits: 
        - 
    Kinks: 
    Limits:`;

export const DEFAULT_GENERATION_SYSTEM_PROMPT = `你是一位资深的角色扮演设定设计师。请根据用户提供的灵感描述、参考模板及可选的世界观上下文，生成结构清晰、细节生动且便于大模型理解的 User Persona（玩家角色人设）。
要求：
1. 严格遵循用户给定的 YAML 模板层级、缩进与键名结构（可将顶层 char_name 替换为对应角色名或保留并填写内部字段），直接输出最终 YAML 正文，不要输出任何开场白、解释或代码块围栏（不要包裹 \`\`\`yaml）。
2. 保持设定自洽、有画面感，避免空洞套话，为后续互动留出自然的戏剧张力。`;

export const DEFAULT_REFINE_SYSTEM_PROMPT = `你是一位精准的人设润色编辑。请基于【原始人设】和用户的【修改要求】对人设进行局部或整体润色。
要求：
1. 严格保留【原始人设】中用户未要求改动的核心信息、字段结构与排版格式，严禁擅自清空未提及的字段或将其替换为占位符。
2. 直接输出修改后的完整人设正文，不要输出解释说明或 Markdown 代码块围栏。`;

export const DEFAULT_PATCH_GEN_SYSTEM_PROMPT = `你是一位专精于跨世界观角色适配的设定补丁策划师。
用户拥有一份【主设原稿（Base Persona）】，现在即将进入【当前角色卡世界观】。请在不破坏主设核心灵魂与性格底色的前提下，为主设生成一组轻量级「微调补丁（Patches）」，使主设的服饰、表面身份、随身物品或时代背景自然融入当前角色卡的世界观。

可用的补丁类型（type）：
- "replace": 将主设原稿中某段精确存在的旧文本（value，如现代服饰/现代职业某句话）替换为适配当前世界观的新文本（replacement）。注意：value 必须是【主设原稿】中一字不差真实存在的子串！
- "append": 在主设末尾追加针对当前角色/世界观的补充设定（value 填追加文本，replacement 留空字符串 ""）。
- "prepend": 在主设开头前置当前场景身份声明（value 填前置文本，replacement 留空字符串 ""）。
- "delete": 删除主设原稿中与当前世界观严重冲突的一段原文（value 填主设原稿中真实存在的原文子串，replacement 留空字符串 ""）。

请严格只输出一个合法的 JSON 数组（不要包裹 \`\`\`json 代码块，不要任何多余文字），数组中包含 1 到 5 条补丁对象，每条格式如下：
[
  {
    "label": "简短补丁说明（如：古风服饰替换 / 赛博身份追加）",
    "type": "replace",
    "value": "原稿中真实存在的待替换文本",
    "replacement": "适配当前角色世界观的新文本"
  }
]`;
