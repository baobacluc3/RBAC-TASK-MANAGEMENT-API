import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { AddOrganizationMemberDto } from './dto/add-organization-member.dto';
import { CreateOrganizationDto } from './dto/create-organization.dto';
import { UpdateOrganizationMemberDto } from './dto/update-organization-member.dto';
import { UpdateOrganizationDto } from './dto/update-organization.dto';

@Injectable()
export class OrganizationsService {
  private readonly organizationSelect = {
    id: true,
    name: true,
    slug: true,
    status: true,
    ownerId: true,
    createdAt: true,
    updatedAt: true,
    owner: {
      select: {
        id: true,
        email: true,
        name: true,
        avatarUrl: true,
      },
    },
    _count: {
      select: {
        members: true,
        projects: true,
      },
    },
  };

  private readonly memberSelect = {
    id: true,
    organizationId: true,
    userId: true,
    status: true,
    invitedAt: true,
    joinedAt: true,
    createdAt: true,
    updatedAt: true,
    user: {
      select: {
        id: true,
        email: true,
        name: true,
        avatarUrl: true,
        status: true,
      },
    },
    roles: {
      select: {
        role: {
          select: {
            id: true,
            name: true,
            scope: true,
          },
        },
      },
    },
  };

  constructor(private readonly prisma: PrismaService) {}

  async createOrganization(userId: string, dto: CreateOrganizationDto) {
    const name = dto.name.trim();
    const slug = this.normalizeSlug(dto.slug || name);

    const existingOrganization = await this.prisma.organization.findUnique({
      where: {
        slug,
      },
      select: {
        id: true,
      },
    });

    if (existingOrganization) {
      throw new ConflictException('Organization slug is already taken');
    }

    return this.prisma.$transaction(async (tx) => {
      const organization = await tx.organization.create({
        data: {
          name,
          slug,
          ownerId: userId,
          members: {
            create: {
              userId,
              status: 'ACTIVE',
              joinedAt: new Date(),
            },
          },
        },
        select: this.organizationSelect,
      });

      await tx.auditLog.create({
        data: {
          organizationId: organization.id,
          actorId: userId,
          action: 'ORGANIZATION_CREATED',
          entityType: 'Organization',
          entityId: organization.id,
          after: {
            id: organization.id,
            name: organization.name,
            slug: organization.slug,
          },
        },
      });

      return organization;
    });
  }

  async listMyOrganizations(userId: string) {
    const memberships = await this.prisma.organizationMember.findMany({
      where: {
        userId,
        status: {
          in: ['ACTIVE', 'INVITED'],
        },
        organization: {
          status: 'ACTIVE',
        },
      },
      orderBy: {
        createdAt: 'desc',
      },
      select: {
        id: true,
        status: true,
        joinedAt: true,
        invitedAt: true,
        organization: {
          select: this.organizationSelect,
        },
      },
    });

    return memberships.map((membership) => ({
      membershipId: membership.id,
      membershipStatus: membership.status,
      joinedAt: membership.joinedAt,
      invitedAt: membership.invitedAt,
      ...membership.organization,
    }));
  }

  async getOrganization(userId: string, organizationId: string) {
    await this.ensureOrganizationMember(userId, organizationId);

    const organization = await this.prisma.organization.findUnique({
      where: {
        id: organizationId,
      },
      select: this.organizationSelect,
    });

    if (!organization) {
      throw new NotFoundException('Organization not found');
    }

    return organization;
  }

  async updateOrganization(
    userId: string,
    organizationId: string,
    dto: UpdateOrganizationDto,
  ) {
    const organization = await this.ensureOrganizationOwner(
      userId,
      organizationId,
    );

    const data: {
      name?: string;
      slug?: string;
    } = {};

    if (dto.name !== undefined) {
      data.name = dto.name.trim();
    }

    if (dto.slug !== undefined) {
      const nextSlug = this.normalizeSlug(dto.slug);

      if (nextSlug !== organization.slug) {
        const existingOrganization = await this.prisma.organization.findUnique({
          where: {
            slug: nextSlug,
          },
          select: {
            id: true,
          },
        });

        if (existingOrganization) {
          throw new ConflictException('Organization slug is already taken');
        }
      }

      data.slug = nextSlug;
    }

    if (Object.keys(data).length === 0) {
      return this.getOrganization(userId, organizationId);
    }

    return this.prisma.$transaction(async (tx) => {
      const updatedOrganization = await tx.organization.update({
        where: {
          id: organizationId,
        },
        data,
        select: this.organizationSelect,
      });

      await tx.auditLog.create({
        data: {
          organizationId,
          actorId: userId,
          action: 'ORGANIZATION_UPDATED',
          entityType: 'Organization',
          entityId: organizationId,
          before: {
            name: organization.name,
            slug: organization.slug,
          },
          after: {
            name: updatedOrganization.name,
            slug: updatedOrganization.slug,
          },
        },
      });

      return updatedOrganization;
    });
  }

  async listMembers(userId: string, organizationId: string) {
    await this.ensureOrganizationMember(userId, organizationId);

    return this.prisma.organizationMember.findMany({
      where: {
        organizationId,
      },
      orderBy: {
        createdAt: 'asc',
      },
      select: this.memberSelect,
    });
  }

  async addMember(
    userId: string,
    organizationId: string,
    dto: AddOrganizationMemberDto,
  ) {
    await this.ensureOrganizationOwner(userId, organizationId);

    const email = dto.email.trim().toLowerCase();

    const userToAdd = await this.prisma.user.findUnique({
      where: {
        email,
      },
      select: {
        id: true,
        email: true,
        status: true,
      },
    });

    if (!userToAdd) {
      throw new NotFoundException(
        'User not found. The user must register before being added to a workspace.',
      );
    }

    if (userToAdd.status !== 'ACTIVE') {
      throw new BadRequestException('Cannot add an inactive user');
    }

    const existingMembership = await this.prisma.organizationMember.findUnique({
      where: {
        organizationId_userId: {
          organizationId,
          userId: userToAdd.id,
        },
      },
      select: {
        id: true,
        status: true,
      },
    });

    if (existingMembership) {
      throw new ConflictException('User is already a member of this workspace');
    }

    return this.prisma.$transaction(async (tx) => {
      const membership = await tx.organizationMember.create({
        data: {
          organizationId,
          userId: userToAdd.id,
          status: 'ACTIVE',
          joinedAt: new Date(),
        },
        select: this.memberSelect,
      });

      await tx.auditLog.create({
        data: {
          organizationId,
          actorId: userId,
          action: 'ORGANIZATION_MEMBER_ADDED',
          entityType: 'OrganizationMember',
          entityId: membership.id,
          after: {
            userId: userToAdd.id,
            email: userToAdd.email,
            status: membership.status,
          },
        },
      });

      return membership;
    });
  }

  async updateMember(
    userId: string,
    organizationId: string,
    memberId: string,
    dto: UpdateOrganizationMemberDto,
  ) {
    const organization = await this.ensureOrganizationOwner(
      userId,
      organizationId,
    );

    const member = await this.prisma.organizationMember.findFirst({
      where: {
        id: memberId,
        organizationId,
      },
      select: {
        id: true,
        userId: true,
        status: true,
      },
    });

    if (!member) {
      throw new NotFoundException('Organization member not found');
    }

    if (member.userId === organization.ownerId && dto.status !== 'ACTIVE') {
      throw new BadRequestException('Cannot suspend the organization owner');
    }

    return this.prisma.$transaction(async (tx) => {
      const updatedMember = await tx.organizationMember.update({
        where: {
          id: memberId,
        },
        data: {
          status: dto.status,
          ...(dto.status === 'ACTIVE' && {
            joinedAt: new Date(),
          }),
        },
        select: this.memberSelect,
      });

      await tx.auditLog.create({
        data: {
          organizationId,
          actorId: userId,
          action: 'ORGANIZATION_MEMBER_UPDATED',
          entityType: 'OrganizationMember',
          entityId: memberId,
          before: {
            status: member.status,
          },
          after: {
            status: updatedMember.status,
          },
        },
      });

      return updatedMember;
    });
  }

  async removeMember(userId: string, organizationId: string, memberId: string) {
    const organization = await this.ensureOrganizationOwner(
      userId,
      organizationId,
    );

    const member = await this.prisma.organizationMember.findFirst({
      where: {
        id: memberId,
        organizationId,
      },
      select: {
        id: true,
        userId: true,
      },
    });

    if (!member) {
      throw new NotFoundException('Organization member not found');
    }

    if (member.userId === organization.ownerId) {
      throw new BadRequestException('Cannot remove the organization owner');
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.organizationMember.delete({
        where: {
          id: memberId,
        },
      });

      await tx.auditLog.create({
        data: {
          organizationId,
          actorId: userId,
          action: 'ORGANIZATION_MEMBER_REMOVED',
          entityType: 'OrganizationMember',
          entityId: memberId,
          before: {
            userId: member.userId,
          },
        },
      });
    });

    return {
      success: true,
    };
  }

  private async ensureOrganizationMember(
    userId: string,
    organizationId: string,
  ) {
    const membership = await this.prisma.organizationMember.findUnique({
      where: {
        organizationId_userId: {
          organizationId,
          userId,
        },
      },
      select: {
        id: true,
        status: true,
        organization: {
          select: {
            id: true,
            status: true,
          },
        },
      },
    });

    if (!membership || membership.organization.status !== 'ACTIVE') {
      throw new NotFoundException('Organization not found');
    }

    if (membership.status !== 'ACTIVE') {
      throw new ForbiddenException(
        'You are not an active member of this organization',
      );
    }

    return membership;
  }

  private async ensureOrganizationOwner(
    userId: string,
    organizationId: string,
  ) {
    const organization = await this.prisma.organization.findUnique({
      where: {
        id: organizationId,
      },
      select: {
        id: true,
        name: true,
        slug: true,
        ownerId: true,
        status: true,
      },
    });

    if (!organization || organization.status !== 'ACTIVE') {
      throw new NotFoundException('Organization not found');
    }

    if (organization.ownerId !== userId) {
      throw new ForbiddenException(
        'Only the organization owner can perform this action',
      );
    }

    return organization;
  }

  private normalizeSlug(value: string) {
    const slug = value
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');

    if (slug.length < 2) {
      throw new BadRequestException(
        'Slug must contain at least 2 valid characters',
      );
    }

    return slug;
  }
}
