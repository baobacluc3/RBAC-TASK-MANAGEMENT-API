import {
  ConflictException,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService, JwtSignOptions } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { LoginDto } from './dto/login.dto';
import { LogoutDto } from './dto/logout.dto';
import { RefreshTokenDto } from './dto/refresh-token.dto';
import { RegisterDto } from './dto/register.dto';
import { JwtPayload } from './types/jwt-payload.type';

type SafeUser = {
  id: string;
  email: string;
  name: string | null;
  status: string;
  createdAt?: Date;
  updatedAt?: Date;
};

@Injectable()
export class AuthService {
  private readonly userSelect = {
    id: true,
    email: true,
    name: true,
    status: true,
    createdAt: true,
    updatedAt: true,
  };

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
  ) {}

  async register(dto: RegisterDto) {
    const email = dto.email.trim().toLowerCase();

    const existingUser = await this.prisma.user.findUnique({
      where: { email },
    });

    if (existingUser) {
      throw new ConflictException('Email is already registered');
    }

    const passwordHash = await bcrypt.hash(dto.password, 12);

    const user = await this.prisma.user.create({
      data: {
        email,
        passwordHash,
        name: dto.name?.trim() || null,
      },
      select: this.userSelect,
    });

    return this.buildAuthResponse(user);
  }

  async login(dto: LoginDto) {
    const email = dto.email.trim().toLowerCase();

    const user = await this.prisma.user.findUnique({
      where: { email },
      select: {
        ...this.userSelect,
        passwordHash: true,
      },
    });

    if (!user) {
      throw new UnauthorizedException('Invalid email or password');
    }

    const isPasswordValid = await bcrypt.compare(
      dto.password,
      user.passwordHash,
    );

    if (!isPasswordValid) {
      throw new UnauthorizedException('Invalid email or password');
    }

    this.ensureActiveUser(user);

    const { passwordHash, ...safeUser } = user;

    return this.buildAuthResponse(safeUser);
  }

  async refresh(dto: RefreshTokenDto) {
    const { tokenId, secret } = this.parseRefreshToken(dto.refreshToken);

    const storedToken = await this.prisma.refreshToken.findUnique({
      where: {
        id: tokenId,
      },
      include: {
        user: {
          select: this.userSelect,
        },
      },
    });

    if (!storedToken) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    if (storedToken.revokedAt) {
      throw new UnauthorizedException('Refresh token has been revoked');
    }

    if (storedToken.expiresAt <= new Date()) {
      throw new UnauthorizedException('Refresh token has expired');
    }

    const incomingHash = this.hashRefreshTokenSecret(secret);

    if (!this.safeCompareHashes(storedToken.tokenHash, incomingHash)) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    this.ensureActiveUser(storedToken.user);

    await this.prisma.refreshToken.update({
      where: {
        id: storedToken.id,
      },
      data: {
        revokedAt: new Date(),
      },
    });

    const accessToken = await this.signAccessToken(storedToken.user);
    const refreshToken = await this.createRefreshToken(storedToken.user.id);

    return {
      accessToken,
      refreshToken,
      user: storedToken.user,
    };
  }

  async logout(dto: LogoutDto) {
    const { tokenId } = this.parseRefreshToken(dto.refreshToken);

    await this.prisma.refreshToken.updateMany({
      where: {
        id: tokenId,
        revokedAt: null,
      },
      data: {
        revokedAt: new Date(),
      },
    });

    return {
      success: true,
    };
  }

  private async buildAuthResponse(user: SafeUser) {
    this.ensureActiveUser(user);

    const accessToken = await this.signAccessToken(user);
    const refreshToken = await this.createRefreshToken(user.id);

    return {
      accessToken,
      refreshToken,
      user,
    };
  }

  private async signAccessToken(user: SafeUser) {
    const payload: JwtPayload = {
      sub: user.id,
      email: user.email,
    };

    const expiresIn = this.configService.get<string>('JWT_EXPIRES_IN') ?? '15m';

    const signOptions: JwtSignOptions = {
      expiresIn: expiresIn as any,
    };

    return this.jwtService.signAsync(payload, signOptions);
  }

  private async createRefreshToken(userId: string) {
    const secret = randomBytes(64).toString('base64url');
    const tokenHash = this.hashRefreshTokenSecret(secret);

    const expiresAt = new Date(
      Date.now() + this.getRefreshTokenExpiresDays() * 24 * 60 * 60 * 1000,
    );

    const storedToken = await this.prisma.refreshToken.create({
      data: {
        userId,
        tokenHash,
        expiresAt,
      },
    });

    return `${storedToken.id}.${secret}`;
  }

  private parseRefreshToken(refreshToken: string) {
    const parts = refreshToken.split('.');

    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    return {
      tokenId: parts[0],
      secret: parts[1],
    };
  }

  private hashRefreshTokenSecret(secret: string) {
    return createHash('sha256').update(secret).digest('hex');
  }

  private safeCompareHashes(a: string, b: string) {
    try {
      const aBuffer = Buffer.from(a, 'hex');
      const bBuffer = Buffer.from(b, 'hex');

      return (
        aBuffer.length === bBuffer.length && timingSafeEqual(aBuffer, bBuffer)
      );
    } catch {
      return false;
    }
  }

  private getRefreshTokenExpiresDays() {
    const value = Number(
      this.configService.get<string>('REFRESH_TOKEN_EXPIRES_DAYS') ?? '7',
    );

    return Number.isFinite(value) && value > 0 ? value : 7;
  }

  private ensureActiveUser(user: { status: string }) {
    if (user.status !== 'ACTIVE') {
      throw new ForbiddenException('User account is not active');
    }
  }
}
