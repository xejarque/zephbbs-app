// Genera los fixtures de reglas de ajedrez y damas a partir del motor REAL del firmware
// (ZephCore: BbsChess.cpp / BbsCheckers.cpp), jugando partidas aleatorias con semilla fija.
// Cada línea JSON: posición, jugadas legales y la posición resultante de cada una.
// Uso: packages/bbs-core/rules-fixtures/generate.sh <ruta a zephcore/helpers/bbs>
#include "BbsChess.h"
#include "BbsCheckers.h"

#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <string>
#include <vector>

using namespace bbs;

static uint64_t rngState = 0x9E3779B97F4A7C15ull;
static uint32_t rnd() {
  rngState ^= rngState << 13;
  rngState ^= rngState >> 7;
  rngState ^= rngState << 17;
  return (uint32_t)(rngState >> 11);
}

static std::string fnv(const std::string& str) {
  uint32_t h = 2166136261u;
  for (unsigned char c : str) {
    h ^= c;
    h *= 16777619u;
  }
  char buf[12];
  std::snprintf(buf, sizeof(buf), "%08x", h);
  return buf;
}

static std::string uci(const ChessMove& mv) {
  std::string s;
  s += (char)('a' + (mv.from & 7));
  s += (char)('1' + (mv.from >> 3));
  s += (char)('a' + (mv.to & 7));
  s += (char)('1' + (mv.to >> 3));
  switch (mv.promo) {
    case CH_WN: s += 'n'; break;
    case CH_WB: s += 'b'; break;
    case CH_WR: s += 'r'; break;
    case CH_WQ: s += 'q'; break;
    default: break;
  }
  return s;
}

static std::string fenOf(const ChessMatch& m) {
  char buf[96];
  chessToFen(m, buf, sizeof(buf));
  return buf;
}

static std::string boardOf(const CheckersMatch& m) {
  char buf[40];
  checkersToCompactBoard(m, buf, sizeof(buf));
  return std::string(buf) + (m.turn ? " b" : " w");
}

static void emitChess(const ChessMatch& m) {
  ChessMove moves[256];
  int n = chessGenerateLegalMoves(m, moves, 256);
  std::printf("{\"k\":\"c\",\"pos\":\"%s\",\"status\":%d,\"moves\":{", fenOf(m).c_str(), (int)m.status);
  for (int i = 0; i < n; i++) {
    ChessMatch next = m;
    char u[8];
    std::string s = uci(moves[i]);
    std::snprintf(u, sizeof(u), "%s", s.c_str());
    chessApplyUciMove(next, u, 0);
    std::printf("%s\"%s\":[\"%s\",%d]", i ? "," : "", s.c_str(), fnv(fenOf(next)).c_str(), (int)next.status);
  }
  std::printf("}}\n");
}

static void emitCheckers(const CheckersMatch& m) {
  CheckersMove moves[96];
  int n = checkersGenerateLegalMoves(m, moves, 96);
  std::printf("{\"k\":\"k\",\"pos\":\"%s\",\"status\":%d,\"moves\":{", boardOf(m).c_str(), (int)m.status);
  for (int i = 0; i < n; i++) {
    CheckersMatch next = m;
    char s[20];
    checkersMoveToStr(moves[i], s, sizeof(s));
    checkersApplyMove(next, s, 0);
    std::printf("%s\"%s\":[\"%s\",%d]", i ? "," : "", s, fnv(boardOf(next)).c_str(), (int)next.status);
  }
  std::printf("}}\n");
}


// Posiciones curadas: lo que el juego aleatorio casi nunca alcanza.
static ChessMatch chessFrom(const char* rows[8], uint8_t turn, uint8_t castling, int ep) {
  // rows[0] = rank 8 ... rows[7] = rank 1; '.' vacío.
  ChessMatch m;
  const uint8_t pub[PUBKEY_LEN] = {0};
  chessInit(m, 1, pub, "W", pub, "B", false, 0);
  for (int i = 0; i < 64; i++) m.board[i] = CH_EMPTY;
  for (int r = 0; r < 8; r++) {
    for (int f = 0; f < 8; f++) {
      int8_t p = CH_EMPTY;
      switch (rows[r][f]) {
        case 'P': p = CH_WP; break; case 'N': p = CH_WN; break; case 'B': p = CH_WB; break;
        case 'R': p = CH_WR; break; case 'Q': p = CH_WQ; break; case 'K': p = CH_WK; break;
        case 'p': p = CH_BP; break; case 'n': p = CH_BN; break; case 'b': p = CH_BB; break;
        case 'r': p = CH_BR; break; case 'q': p = CH_BQ; break; case 'k': p = CH_BK; break;
        default: break;
      }
      m.board[(7 - r) * 8 + f] = p;
    }
  }
  m.turn = turn;
  m.castling = castling;
  m.ep_sq = (int8_t)ep;
  return m;
}

static CheckersMatch checkersFrom(const char* b32, uint8_t turn) {
  CheckersMatch m;
  const uint8_t pub[PUBKEY_LEN] = {0};
  checkersInit(m, 1, pub, "W", pub, "B", false, 0);
  for (int i = 0; i < 32; i++) {
    switch (b32[i]) {
      case 'w': m.board[i] = CK_WM; break; case 'W': m.board[i] = CK_WK; break;
      case 'b': m.board[i] = CK_BM; break; case 'B': m.board[i] = CK_BK; break;
      default: m.board[i] = CK_EMPTY; break;
    }
  }
  m.turn = turn;
  return m;
}

static void emitCurated() {
  {  // enroque ambos lados, torres en casa
    const char* r[8] = {"r...k..r", "pppppppp", "........", "........", "........", "........", "PPPPPPPP", "R...K..R"};
    emitChess(chessFrom(r, 0, 0x0F, -1)); emitChess(chessFrom(r, 1, 0x0F, -1));
  }
  {  // enroque bloqueado por casilla atacada (torre negra en f8 ataca f1) y rey en jaque
    const char* r[8] = {"....kr..", "........", "........", "........", "........", "........", "........", "R...K..R"};
    emitChess(chessFrom(r, 0, 0x03, -1));
    const char* j[8] = {"....r.k.", "........", "........", "........", "........", "........", "........", "R...K..R"};
    emitChess(chessFrom(j, 0, 0x03, -1));
  }
  {  // captura al paso (peón negro acaba de avanzar d7d5, ep d6 = 43) y su clavada
    const char* r[8] = {"....k...", "........", "........", "...pP...", "........", "........", "........", "....K..."};
    emitChess(chessFrom(r, 0, 0, 43));
    const char* c[8] = {"k.......", "........", "........", "r..pP..K", "........", "........", "........", "........"};
    emitChess(chessFrom(c, 0, 0, 43));  // ep que deja al rey en jaque horizontal: ilegal
  }
  {  // promociones con y sin captura, y ahogado
    const char* r[8] = {"..r.k...", "...P....", "........", "........", "........", "........", "........", "....K..."};
    emitChess(chessFrom(r, 0, 0, -1));
    const char* b[8] = {"....k...", "........", "........", "........", "........", "........", "p.......", "R...K.N."};
    emitChess(chessFrom(b, 1, 0, -1));
    const char* a[8] = {"k.......", "..Q.....", "...K....", "........", "........", "........", "........", "........"};
    emitChess(chessFrom(a, 1, 0, -1));  // ahogado
  }
  {  // clavada de pieza y jaque doble
    const char* r[8] = {"....r.k.", "........", "........", "........", "....b...", "........", "....N...", "....K..."};
    emitChess(chessFrom(r, 0, 0, -1));
  }
  // damas: cada fila de tablero son 4 casillas oscuras (rank 1 primero).
  {
    // salto triple a1-c3-e5-g7 de un peón blanco
    emitCheckers(checkersFrom("w..." "b..." "...." ".b.." "...." "..b." "...." "....", 0));
    // captura obligatoria con dos saltos posibles (hay que ignorar los pasos simples)
    emitCheckers(checkersFrom("...." "...." ".w.." "b.b." "...." "...." "...." "....", 0));
    // peón negro que corona al saltar: el salto termina ahí
    emitCheckers(checkersFrom("...." "w..." ".b.." "...." "...." "...." "...." "....", 1));
    // dama blanca con salto múltiple hacia delante y hacia atrás
    emitCheckers(checkersFrom("...." "...." "...." ".W.." ".b.." "...." ".b.." "...."  , 0));
    // dama negra sin capturas, solo pasos simples en todas las direcciones
    emitCheckers(checkersFrom("...." "...." "...." "...." ".B.." "...." "...." "....", 1));
    // peón en el borde sin movimientos y bando sin piezas
    emitCheckers(checkersFrom("...w" "...b" "...." "...." "...." "...." "...." "....", 0));
    emitCheckers(checkersFrom("...." "...." "...." "...." "...." "...." "...." "....", 0));
  }
}

int main() {
  emitCurated();
  const uint8_t pub[PUBKEY_LEN] = {0};
  const int GAMES = 14;
  const int MAX_PLIES = 220;

  for (int g = 0; g < GAMES; g++) {
    ChessMatch m;
    chessInit(m, 1, pub, "W", pub, "B", false, 0);
    for (int ply = 0; ply < MAX_PLIES && m.status == GAME_ACTIVE; ply++) {
      emitChess(m);
      ChessMove moves[256];
      int n = chessGenerateLegalMoves(m, moves, 256);
      if (n == 0) break;
      std::string s = uci(moves[rnd() % n]);
      char u[8];
      std::snprintf(u, sizeof(u), "%s", s.c_str());
      chessApplyUciMove(m, u, 0);
    }
    emitChess(m);
  }

  for (int g = 0; g < GAMES; g++) {
    CheckersMatch m;
    checkersInit(m, 1, pub, "W", pub, "B", false, 0);
    for (int ply = 0; ply < MAX_PLIES && m.status == GAME_ACTIVE; ply++) {
      emitCheckers(m);
      CheckersMove moves[96];
      int n = checkersGenerateLegalMoves(m, moves, 96);
      if (n == 0) break;
      char s[20];
      checkersMoveToStr(moves[rnd() % n], s, sizeof(s));
      checkersApplyMove(m, s, 0);
    }
    emitCheckers(m);
  }
  return 0;
}
