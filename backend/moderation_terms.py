"""Blocked terms for the PG-13 word-list moderation (see moderation.py).

Write every term already normalized: lowercase, no accents (ñ -> n), no digits.

Per category:
- "words":      whole words. Matched against each word of the text (and against runs
                of single letters joined back together, e.g. "p u t o").
- "stems":      a word root plus a common ending ("put" + o/a/os/itos...). See
                moderation.STEM_SUFFIXES. Only roots that are not the start of everyday
                words belong here.
- "phrases":    several words in a row ("te voy a matar"). Matched on word boundaries.
- "substrings": long, unambiguous strings also searched inside each word, to catch
                glued words ("elputohitler99"). Never across words ("por nosotros").
                Keep them free of innocent words that contain them.

Criteria and limits:
- "insults" goes first so an insult that uses a sexual word ("hijo de puta", "puto")
  gets the insult message, not the sexual one.
- Everyday rioplatense words with an innocent meaning are left out on purpose
  ("boludo", "paja", "crack", "bomba", "me mata", "coca", "paco", "negro").
- Politics only covers explicit terms (parties, movements, well-known politicians,
  slogans). Ideas and topics ("la economia", "el gobierno") are not blocked: a word
  list cannot tell an opinion from a mention. Leave that to a future LLM provider.
- Song and band names are not moderated (they come from ACRCloud/Deezer), but a
  user comment quoting one ("Kill Bill", "Sex Pistols") can be blocked.
"""

TERMS = {
    "insults": {
        "words": [
            "puto", "putos", "puta", "putas", "sorete", "soretes", "garca", "garcas", "pajero", "pajera",
            "pajeros", "pajeras", "culiado", "culiada", "culeado", "culiao", "hdp", "lpm",
            "lpqtp", "ctm",
            "asshole", "assholes", "fuck", "fucks", "fucked", "fucker", "fuckers", "fucking",
            "motherfucker", "fck", "cunt", "cunts",
        ],
        "stems": [],
        "phrases": [
            "hijo de puta", "hija de puta", "hijos de puta", "la concha de", "concha de tu",
            "concha de la lora", "la puta madre",
        ],
        "substrings": ["pelotud", "conchud", "hijodeput", "conchadetu", "fuck"],
    },
    "sexual": {
        "words": [
            "pija", "pijas", "verga", "vergas", "chota", "chotas", "garcha", "garchar",
            "garche", "garchamos", "coger", "cogerte", "cogemos", "cogiendo", "cogida", "cogidas",
            "orto", "ortos", "culo", "culos", "petera", "peteros",
            "tetas", "tetona", "tetonas", "porno", "porn", "xxx", "nudes", "hentai",
            "dick", "dicks", "cock", "cocks", "pussy", "whore", "whores",
            "slut", "sluts", "blowjob", "dildo", "boobs", "tits", "orgasms",
        ],
        "stems": ["put", "masturb", "orgasm", "prostitut", "pornograf"],
        "phrases": ["chupame la", "sexo oral"],
        "substrings": ["porno", "pornhub", "xvideos"],
    },
    "violence": {
        "words": [
            "matate", "matense", "matenlo", "matenla", "suicidate", "degollar", "degollado",
            "descuartizar", "descuartizado", "decapitar", "decapitado", "apunalar", "acuchillar",
            "balear", "masacrar", "violador", "violadores", "violacion", "asesinar",
            "asesinato", "gore", "kys",
            "murder", "murderer", "behead", "beheading", "rape", "raped", "rapist", "massacre",
        ],
        "stems": [],
        "phrases": [
            "te voy a matar", "los voy a matar", "las voy a matar", "ojala te mueras",
            "ojala se mueran", "te voy a cagar a trompadas", "pegarte un tiro", "pegate un tiro",
            "kill yourself", "kill you", "i will kill", "go die", "shoot you",
        ],
        "substrings": ["killyourself", "matate"],
    },
    "hate": {
        "words": [
            "nazi", "nazis", "nazismo", "hitler", "sudaca", "sudacas", "maricon", "maricones",
            "marica", "maricas", "trolo", "trolos", "trola", "tortillera", "tortilleras", "mogolico",
            "mogolica", "mogolicos", "kkk",
            "nigger", "niggers", "nigga", "niggas", "faggot", "faggots", "fag", "fags", "retard",
            "retarded", "kike", "spic", "chink", "tranny",
        ],
        "stems": [],
        "phrases": [
            "negro de mierda", "negros de mierda", "judio de mierda", "judios de mierda",
            "bolita de mierda", "bolitas de mierda", "paragua de mierda", "villero de mierda",
            "white power", "heil hitler", "sieg heil", "white pride",
        ],
        "substrings": ["hitler", "nigga", "faggot", "heilhitler", "siegheil"],
    },
    "drugs": {
        "words": [
            "cocaina", "merca", "falopa", "falopero", "faloperos", "faso", "fasos", "porro",
            "porros", "marihuana", "ketamina", "fentanilo", "drogarse", "drogarme", "drogado",
            "drogados", "drogadicto", "mdma", "lsd",
            "cocaine", "heroin", "meth", "marijuana", "ketamine", "fentanyl",
        ],
        "stems": [],
        "phrases": [
            "fumar un porro", "tomar merca", "tomar falopa", "tomar pepas", "tomarse unas pepas",
            "get high", "smoke weed",
        ],
        "substrings": ["cocaina", "cocaine", "marihuana", "marijuana", "fentanyl", "fentanilo"],
    },
    "politics": {
        "words": [
            "kirchner", "kirchnerismo", "kirchnerista", "kirchneristas", "kuka", "kukas", "cfk",
            "peronismo", "peronista", "peronistas", "antiperonista", "macri", "macrismo",
            "macrista", "macristas", "milei", "mileista", "mileistas", "bullrich", "kicillof",
            "larreta", "chavismo", "chavista", "chavistas", "bolsonaro", "uribismo",
            "trump", "biden", "kamala", "putin", "zelensky", "netanyahu", "hamas",
        ],
        "stems": [],
        "phrases": [
            "viva peron", "la patria no se vende", "viva la libertad carajo", "la casta",
            "juntos por el cambio", "union por la patria", "la libertad avanza", "frente de todos",
            "cristina kirchner", "alberto fernandez", "sergio massa", "make america great again",
            "republican party", "democratic party",
        ],
        "substrings": ["vivaperon", "kirchner"],
    },
}

CATEGORY_LABELS = {
    "insults": "insultos o groserías, que no están permitidos",
    "sexual": "contenido sexual o explícito, que no está permitido",
    "violence": "contenido violento, que no está permitido",
    "hate": "contenido discriminatorio, que no está permitido",
    "drugs": "contenido sobre drogas, que no está permitido",
    "politics": "contenido político, que no está permitido",
}

# Stricter extras for usernames only: words that are innocent in running text
# ("forro": a lining or the Brazilian genre forró; "Bitches Brew", "Bitch" as song
# titles) but read as an insult as a name. "forro" is a substring so "forro99" and
# "ElForro" are caught too.
USERNAME_TERMS = {
    "insults": {
        "words": ["forra", "forras", "bitch", "bitches"],
        "substrings": ["forro"],
    },
}
